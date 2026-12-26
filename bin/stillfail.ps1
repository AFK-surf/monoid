# still.fail's command line on Windows (bin/stillfail is Unix's): `uninstall`, which stillfail.cmd beside this runs here
# (a release with no stillfail-cli.exe in it is taken away too), and for a caller of its own every other command, which
# is stillfail-cli.exe's (pion/cli: RunCli below), from a clone or from an installed release (~\.stillfail\app, see
# cloud/src/install.ts's install.ps1):
#   stillfail start [--port N]                    runs the station in this window (the installed one runs at logon)
#   stillfail status                              where the station is: its workspace and cloud, whether it is online
#   stillfail engine                              which engine the station runs on, why, and when that ends
#   stillfail update [--beta|--stable]            updates this station to its cloud's latest release, on its channel
#   stillfail station enroll <cloud-origin> <token> [--provider comma]
#   stillfail station id
#   stillfail lock status|reset                   the workspace lock on this station
#   stillfail lock reset --workspace <id>         the lock of a workspace it joined
#   stillfail screen-service install|uninstall|status
#                                                 optional LocalSystem service for UAC, elevated windows, and lock screen
#   stillfail uninstall [--purge]                 stops the station for good: its scheduled tasks, its processes, its
#                                                 release and ~\.local\bin's command gone; its chats, memory and secrets
#                                                 kept in the data (<data>\uninstalled says so) unless --purge
# The data is in $env:STILLFAIL_DATA, default ~\.stillfail (another product's own: below).
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $PSScriptRoot
# From a release in another product's data directory beside still.fail's (~\.monoid\app, as its app and its command run
# it: client/i18n/brand.ts), that product's.
$own = Join-Path $env:USERPROFILE '.stillfail'
$release = try { [IO.Path]::GetFullPath($here).TrimEnd('\', '/') } catch { '' }
$userDir = try { [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/') } catch { '' }
if ($release -and $userDir -and (Split-Path -Leaf $release) -eq 'app') {
  $dir = Split-Path -Parent $release
  if ((Split-Path -Parent $dir) -eq $userDir -and (Split-Path -Leaf $dir) -match '^\.[^.]') { $own = $dir }
}
$data = if ($env:STILLFAIL_DATA) { $env:STILLFAIL_DATA } else { $own }
$a = @($args)

# Every command not below, the usage too, is stillfail-cli.exe's, one for every platform (pion/cli/packages/main_cli;
# STILLFAIL_CLI names another, a clone's), told which release this is. stillfail.cmd runs it without PowerShell.
# Started by .NET, not `&`: PowerShell 5.1 drops an empty argument and the quotes inside one, and under Stop makes a
# redirected stderr an error. Each argument quoted as CommandLineToArgvW reads it back; the child has this process's
# stdin, stdout and stderr, and its exit code is the command's.
function QuoteArg([string] $s) {
  if ($s -ne '' -and $s -notmatch '[\s"]') { return $s }
  $s = [regex]::Replace($s, '(\\*)"', { param($m) $m.Groups[1].Value * 2 + '\"' })
  $s = [regex]::Replace($s, '(\\+)\z', { param($m) $m.Groups[1].Value * 2 })
  return '"' + $s + '"'
}
function RunCli {
  $released = Join-Path $here 'station\stillfail-cli.exe'
  $cli = @($env:STILLFAIL_CLI, $released) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
  if (-not $cli) { [Console]::Error.WriteLine("stillfail: no $released; reinstall still.fail (in a clone, name one built by STILLFAIL_CLI)"); exit 1 }
  # update and replace put another release where this program is: they run from a copy of it in the temporary folder
  # (as stillfail.cmd runs them), a program running from a folder keeping it from being moved.
  $copy = $null
  if ($a.Count -gt 0 -and $a[0] -in 'update', 'replace') {
    $copy = Join-Path $env:TEMP "stillfail-cli-$PID.exe"
    Copy-Item -LiteralPath $cli -Destination $copy -Force
    $cli = $copy
  }
  $start = New-Object System.Diagnostics.ProcessStartInfo $cli
  $start.UseShellExecute = $false
  # (Set-Location moves PowerShell's location, not the process's: a relative --data is the person's location's)
  $start.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath
  $start.Arguments = (@($a) | ForEach-Object { QuoteArg $_ }) -join ' '
  $env:STILLFAIL_CLI_APP = $here
  try {
    try { $child = [System.Diagnostics.Process]::Start($start) } finally { $env:STILLFAIL_CLI_APP = $null }
    $child.WaitForExit()
    $code = $child.ExitCode
  } finally {
    if ($copy) { Remove-Item -LiteralPath $copy -Force -ErrorAction SilentlyContinue }
  }
  exit $code
}

# The station here taken away (the app's 卸载本机 Station does the same: pion/app/packages/stillfail_host/native/stillfail_station_win.c, and the app's
# own uninstaller: pion/app/windows/setup.c). Its tasks as install.ps1 named them (cloud/src/install-windows.ts,
# windows.json for a station apart): for a data directory of its own ($env:STILLFAIL_DATA, a test's), only a task that
# runs that directory, never the person's own station beside it.
function Uninstall([bool] $purge) {
  $ProgressPreference = 'SilentlyContinue'
  $full = try { [IO.Path]::GetFullPath($data).TrimEnd('\', '/') } catch { '' }
  if (-not $full -or $full -eq [IO.Path]::GetPathRoot($full).TrimEnd('\', '/') -or $full -eq $env:USERPROFILE.TrimEnd('\', '/')) {
    [Console]::Error.WriteLine("stillfail uninstall: refusing to remove $data"); exit 2
  }
  $product = 'stillfail'; $productName = 'still.fail'
  if ((Split-Path -Leaf $full) -eq '.monoid') { $product = 'monoid'; $productName = 'monoid' }
  $apart = $full -ne (Join-Path $env:USERPROFILE ".$product")
  $kept = $null
  try { $kept = Get-Content -Raw -Encoding UTF8 (Join-Path $full 'windows.json') | ConvertFrom-Json } catch {}
  $task = if ($kept.task) { $kept.task } else { "$productName station" }
  $bin = if ($kept.bin) { $kept.bin } else { Join-Path $env:USERPROFILE '.local\bin' }
  $app = Join-Path $full 'app'
  # (and by the product's own name, where install.ps1 gave them another's and did not get to let go of one)
  $before = "$productName station"
  $olds = @(if ($before -ne $task) { $before, "$before rescue" })
  $tasks = @(foreach ($name in @($task, "$task update", "$task elevation", "$task rescue") + $olds) {
    $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($t -and -not (($apart -or $name -in $olds) -and -not (@($t.Actions) | Where-Object { ([string]$_.Execute + ' ' + [string]$_.Arguments).Contains($full) }))) { $t }
  })
  # A station with administrator rights is not this one's to end without them: nothing is touched then, or it would run on
  # with no task and its files half gone. (Asked of Windows by registering the task as it is: a person who is no
  # administrator may do that for a task of their own, whose level then gives it nothing.)
  if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    foreach ($t in $tasks | Where-Object { [string]$_.Principal.RunLevel -eq 'Highest' }) {
      try { Register-ScheduledTask -TaskName $t.TaskName -Xml (Export-ScheduledTask -TaskName $t.TaskName -ErrorAction Stop) -Force -ErrorAction Stop | Out-Null } catch {
        [Console]::Error.WriteLine("stillfail uninstall: nothing was changed. This station runs with administrator rights: open PowerShell as administrator, then run $product uninstall"); exit 5
      }
    }
  }
  foreach ($t in $tasks) {
    $name = $t.TaskName
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    try { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop } catch { [Console]::Error.WriteLine("stillfail uninstall: task $name not removed: $($_.Exception.Message)") }
  }
  if (-not $apart -and (Get-Service -Name 'StillfailScreenService' -ErrorAction SilentlyContinue)) {
    $svcBin = 'C:\Program Files\still.fail\screen-service\stillfail-screen-svc.exe'
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($isAdmin -and (Test-Path -LiteralPath $svcBin)) {
      & $svcBin uninstall | Out-Null
    } else {
      [Console]::Error.WriteLine('stillfail uninstall: StillfailScreenService is still installed (run `stillfail screen-service uninstall` as administrator to remove it)')
    }
  }
  # What still runs of it: the launcher by its pid as it said it, and whatever runs from its release (by <app> in their
  # command lines, as install.ps1 ends them before it replaces a release).
  $said = $null
  try { $said = Get-Content (Join-Path $full 'run\station.json') -Raw | ConvertFrom-Json } catch {}
  $ours = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($app) -or ($_.Name -eq 'stillfail-rescue.exe' -and $_.CommandLine.Contains($full)) -or ($said.pid -and $_.ProcessId -eq [int]$said.pid -and $_.CommandLine.Contains($full))) -and $_.Name -in 'node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe', 'stillfail-reader.exe', 'stillfail-pion.exe', 'stillfail-station-pion.exe', 'stillfail-cli.exe', 'stillfail-rescue.exe' } }
  & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(5)
  while ((& $ours) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  $left = @(& $ours)
  if ($left.Count -gt 0) {
    $pids = ($left | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
    [Console]::Error.WriteLine("stillfail uninstall: some processes did not exit in time: $pids")
  }
  # Also stop session/terminal/model/job runners owned by this station before deleting `run`, otherwise orphan
  # stillfail-runner processes keep holding their exclusive Windows named pipes (causing os error 5 on reinstall).
  # And the agents a runner of a release from before left as it ended: only what is in `run` tells them (`told`), and
  # one is that agent only where that runner started it, as it said so.
  $runDir = [IO.Path]::GetFullPath((Join-Path $full 'run') + '/')
  $apps = @(($app + '\'), ($app + '.old')) # (a release an update put aside: app.old-<when>)
  $told = @(Get-ChildItem ($runDir + '*/*.json') -ErrorAction SilentlyContinue | ForEach-Object { try { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } catch {} } | Where-Object { $_.runner -and $_.pid -and $_.startedAt })
  $runners = {
    $all = @(Get-CimInstance Win32_Process)
    foreach ($p in $all) {
      if ($p.Name -notlike 'stillfail-runner*.exe') { continue }
      # (its own, before a `--` that no quotes hold: after that is what it runs, maybe with a `--dir` of its own)
      $m = [regex]::Match([string]$p.CommandLine, '^(?:"[^"]*"|[^"])*?\s--(?:\s|dir(?:\s+|=)(?:"([^"]+)"|(\S+)))')
      $dir = $m.Groups[1].Value + $m.Groups[2].Value
      if ($dir) {
        $val = try { [IO.Path]::GetFullPath($dir) } catch { '' }
        if ($val.StartsWith($runDir, [StringComparison]::OrdinalIgnoreCase)) { $p }
      } elseif ($p.ExecutablePath -and (@($runDir) + $apps | Where-Object { $p.ExecutablePath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { $p }
    }
    foreach ($r in $told) {
      $at = ([datetime]'1970-01-01').AddMilliseconds($r.startedAt)
      $agent = $all | Where-Object { $_.ProcessId -eq $r.pid -and $_.ParentProcessId -eq $r.runner -and $_.CreationDate -and [Math]::Abs(($_.CreationDate.ToUniversalTime() - $at).TotalSeconds - 29) -le 30 }
      # (its runner's pid is another's since, and that one started it, or may have: its own start is not said)
      if ($agent -and -not ($all | Where-Object { $_.ProcessId -eq $r.runner -and $_.Name -notlike 'stillfail-runner*.exe' -and $_.CreationDate -le $agent.CreationDate })) { $agent }
    }
  }
  # Route taskkill stderr inside cmd.exe so Windows PowerShell 5.1 under $ErrorActionPreference='Stop' never aborts on an already-exited PID.
  # (Looked for again until none is there: one may be started as the others end.)
  $rDeadline = (Get-Date).AddSeconds(5)
  do {
    $rLeft = @(& $runners)
    $rLeft | ForEach-Object { & cmd.exe /c "taskkill.exe /PID $($_.ProcessId) /T /F >nul 2>&1" }
    if ($rLeft.Count -gt 0) { Start-Sleep -Milliseconds 250 }
  } while ($rLeft.Count -gt 0 -and (Get-Date) -lt $rDeadline)
  $rLeft = @(& $runners)
  if ($rLeft.Count -gt 0) {
    $rpids = ($rLeft | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
    [Console]::Error.WriteLine("stillfail uninstall: some runner processes did not exit in time: $rpids")
  }
  if ($left.Count -gt 0 -or $rLeft.Count -gt 0) { exit 1 }
  # its command (install.ps1's InstallCli / legacy WriteCmd): where it runs this release
  $cmd = Join-Path $bin "$product.cmd"
  if (Test-Path -LiteralPath $cmd) {
    $runs = Get-Content -Raw -LiteralPath $cmd -ErrorAction SilentlyContinue
    if ($runs -and ($runs.Contains($app) -or $runs.Contains("%USERPROFILE%\.$product\app"))) { Remove-Item -LiteralPath $cmd -Force -ErrorAction SilentlyContinue }
  }
  $exe = Join-Path $bin "$product.exe"
  $sidecar = Join-Path $bin "$product.app"
  $ownsExe = $false
  if (Test-Path -LiteralPath $sidecar) {
    $target = Get-Content -Raw -LiteralPath $sidecar -ErrorAction SilentlyContinue
    if ($target -and $target.Trim().TrimEnd('\', '/').Equals($app.TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)) { $ownsExe = $true }
  } elseif (-not $apart) {
    $ownsExe = $true
  }
  if ($ownsExe) {
    Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $bin -Filter "$product.exe.old*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $exe) {
      Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $exe) {
        $moved = Join-Path $env:TEMP "$product-uninstalled-$PID.exe"
        try { Move-Item -LiteralPath $exe -Destination $moved -Force -ErrorAction Stop } catch { $moved = "$exe.old-$PID"; Move-Item -LiteralPath $exe -Destination $moved -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $moved) {
          $q = $moved.Replace("'", "''")
          $rm = 'for ($i = 0; $i -lt 50; $i++) { Remove-Item -LiteralPath ''' + $q + ''' -Force -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath ''' + $q + ''')) { break }; Start-Sleep -Milliseconds 100 }'
          $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($rm))
          Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
        }
      }
    }
  }
  if (-not $kept.bin -and (Test-Path -LiteralPath $bin) -and -not (Get-ChildItem -Force -LiteralPath $bin)) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($userPath -and (($userPath -split ';') -contains $bin)) {
      [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';') | Where-Object { $_ -and $_ -ne $bin }) -join ';'), 'User')
    }
    Remove-Item -LiteralPath $bin -Force -ErrorAction SilentlyContinue
  }
  # (out of the release: this script and its command are in it)
  Set-Location $env:TEMP
  if ($purge) {
    Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "stillfail: uninstalled, $full removed"
  } else {
    foreach ($part in @('app', 'app.failed', 'app.before-replace', 'bundled', 'node', 'helper', 'run', 'windows.json')) {
      Remove-Item -LiteralPath (Join-Path $full $part) -Recurse -Force -ErrorAction SilentlyContinue
    }
    Get-ChildItem -LiteralPath $full -Directory -Filter 'app.old*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $full) { New-Item -ItemType File -Force (Join-Path $full 'uninstalled') | Out-Null }
    Write-Host "stillfail: uninstalled; chats, memory and secrets kept in $full"
  }
  exit 0
}

switch ("$($a[0]) $($a[1])".Trim()) {
  { $a[0] -eq 'uninstall' } {
    if ($a.Count -eq 1) { Uninstall $false }
    if ($a.Count -eq 2 -and $a[1] -eq '--purge') { Uninstall $true }
    [Console]::Error.WriteLine('usage: stillfail uninstall [--purge]'); exit 2
  }
  default { RunCli }
}
