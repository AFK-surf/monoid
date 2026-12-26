// What a Windows host runs to take this machine's station away: the app's 卸载本机 Station (win_station.c) and its own
// uninstaller (windows/setup.c) for a station the person keeps no app of. bin/stillfail.ps1's `uninstall`, its function
// word for word (scripts/station_uninstall_test.c holds them the same): not the release's own script, which a station
// installed before it carries without, and which is gone where its release was removed by hand. Its tasks, what runs
// of it, its command, its release; its data kept and said taken away (<data>\uninstalled). In plain C with nothing of
// a platform's, so the test links it on every system.
#ifndef MB_STATION_UNINSTALL_H
#define MB_STATION_UNINSTALL_H
#include <stdlib.h>
#include <string.h>

// what it exits with where nothing was changed: installed as administrator, and run without those rights
#define STATION_UNINSTALL_REFUSED 5

// bin/stillfail.ps1's `function Uninstall`, as it is there
static const char station_uninstall_ps[] =
    "function Uninstall([bool] $purge) {\n"
    "  $ProgressPreference = 'SilentlyContinue'\n"
    "  $full = try { [IO.Path]::GetFullPath($data).TrimEnd('\\', '/') } catch { '' }\n"
    "  if (-not $full -or $full -eq [IO.Path]::GetPathRoot($full).TrimEnd('\\', '/') -or $full -eq $env:USERPROFILE.TrimEnd('\\', '/')) {\n"
    "    [Console]::Error.WriteLine(\"stillfail uninstall: refusing to remove $data\"); exit 2\n"
    "  }\n"
    "  $product = 'stillfail'; $productName = 'still.fail'\n"
    "  if ((Split-Path -Leaf $full) -eq '.monoid') { $product = 'monoid'; $productName = 'monoid' }\n"
    "  $apart = $full -ne (Join-Path $env:USERPROFILE \".$product\")\n"
    "  $kept = $null\n"
    "  try { $kept = Get-Content -Raw -Encoding UTF8 (Join-Path $full 'windows.json') | ConvertFrom-Json } catch {}\n"
    "  $task = if ($kept.task) { $kept.task } else { \"$productName station\" }\n"
    "  $bin = if ($kept.bin) { $kept.bin } else { Join-Path $env:USERPROFILE '.local\\bin' }\n"
    "  $app = Join-Path $full 'app'\n"
    "  # (and by the product's own name, where install.ps1 gave them another's and did not get to let go of one)\n"
    "  $before = \"$productName station\"\n"
    "  $olds = @(if ($before -ne $task) { $before, \"$before rescue\" })\n"
    "  $tasks = @(foreach ($name in @($task, \"$task update\", \"$task elevation\", \"$task rescue\") + $olds) {\n"
    "    $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n"
    "    if ($t -and -not (($apart -or $name -in $olds) -and -not (@($t.Actions) | Where-Object { ([string]$_.Execute + ' ' + [string]$_.Arguments).Contains($full) }))) { $t }\n"
    "  })\n"
    "  # A station installed as administrator is not this one's to take away without those rights: nothing is touched then, or\n"
    "  # its task would stay with nothing to start, or the station run on with its files half gone. (Asked of Windows by\n"
    "  # registering each task as it is, whatever its level: a task made as administrator is the administrators'.)\n"
    "  if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {\n"
    "    foreach ($t in $tasks) {\n"
    "      try { Register-ScheduledTask -TaskName $t.TaskName -Xml (Export-ScheduledTask -TaskName $t.TaskName -ErrorAction Stop) -Force -ErrorAction Stop | Out-Null } catch {\n"
    "        [Console]::Error.WriteLine(\"stillfail uninstall: nothing was changed. This station was installed as administrator: open PowerShell as administrator, then run $product uninstall\"); exit 5\n"
    "      }\n"
    "    }\n"
    "  }\n"
    "  foreach ($t in $tasks) {\n"
    "    $name = $t.TaskName\n"
    "    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n"
    "    try { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop } catch { [Console]::Error.WriteLine(\"stillfail uninstall: task $name not removed: $($_.Exception.Message)\") }\n"
    "  }\n"
    "  if (-not $apart -and (Get-Service -Name 'StillfailScreenService' -ErrorAction SilentlyContinue)) {\n"
    "    $svcBin = 'C:\\Program Files\\still.fail\\screen-service\\stillfail-screen-svc.exe'\n"
    "    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)\n"
    "    if ($isAdmin -and (Test-Path -LiteralPath $svcBin)) {\n"
    "      & $svcBin uninstall | Out-Null\n"
    "    } else {\n"
    "      [Console]::Error.WriteLine('stillfail uninstall: StillfailScreenService is still installed (run `stillfail screen-service uninstall` as administrator to remove it)')\n"
    "    }\n"
    "  }\n"
    "  # What still runs of it: the launcher by its pid as it said it, and whatever runs from its release (by <app> in their\n"
    "  # command lines, as install.ps1 ends them before it replaces a release).\n"
    "  $said = $null\n"
    "  try { $said = Get-Content (Join-Path $full 'run\\station.json') -Raw | ConvertFrom-Json } catch {}\n"
    "  $ours = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($app) -or ($_.Name -eq 'stillfail-rescue.exe' -and $_.CommandLine.Contains($full)) -or ($said.pid -and $_.ProcessId -eq [int]$said.pid -and $_.CommandLine.Contains($full))) -and $_.Name -in 'node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe', 'stillfail-reader.exe', 'stillfail-pion.exe', 'stillfail-station-pion.exe', 'stillfail-cli.exe', 'stillfail-rescue.exe' } }\n"
    "  & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\n"
    "  $deadline = (Get-Date).AddSeconds(5)\n"
    "  while ((& $ours) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }\n"
    "  $left = @(& $ours)\n"
    "  if ($left.Count -gt 0) {\n"
    "    $pids = ($left | ForEach-Object { \"$($_.Name)($($_.ProcessId))\" }) -join ', '\n"
    "    [Console]::Error.WriteLine(\"stillfail uninstall: some processes did not exit in time: $pids\")\n"
    "  }\n"
    "  # Also stop session/terminal/model/job runners owned by this station before deleting `run`, otherwise orphan\n"
    "  # stillfail-runner processes keep holding their exclusive Windows named pipes (causing os error 5 on reinstall).\n"
    "  # And the agents a runner of a release from before left as it ended: only what is in `run` tells them (`told`), and\n"
    "  # one is that agent only where that runner started it, as it said so.\n"
    "  $runDir = [IO.Path]::GetFullPath((Join-Path $full 'run') + '/')\n"
    "  $apps = @(($app + '\\'), ($app + '.old')) # (a release an update put aside: app.old-<when>)\n"
    "  $told = @(Get-ChildItem ($runDir + '*/*.json') -ErrorAction SilentlyContinue | ForEach-Object { try { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } catch {} } | Where-Object { $_.runner -and $_.pid -and $_.startedAt })\n"
    "  $runners = {\n"
    "    $all = @(Get-CimInstance Win32_Process)\n"
    "    foreach ($p in $all) {\n"
    "      if ($p.Name -notlike 'stillfail-runner*.exe') { continue }\n"
    "      # (its own, before a `--` that no quotes hold: after that is what it runs, maybe with a `--dir` of its own)\n"
    "      $m = [regex]::Match([string]$p.CommandLine, '^(?:\"[^\"]*\"|[^\"])*?\\s--(?:\\s|dir(?:\\s+|=)(?:\"([^\"]+)\"|(\\S+)))')\n"
    "      $dir = $m.Groups[1].Value + $m.Groups[2].Value\n"
    "      if ($dir) {\n"
    "        $val = try { [IO.Path]::GetFullPath($dir) } catch { '' }\n"
    "        if ($val.StartsWith($runDir, [StringComparison]::OrdinalIgnoreCase)) { $p }\n"
    "      } elseif ($p.ExecutablePath -and (@($runDir) + $apps | Where-Object { $p.ExecutablePath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { $p }\n"
    "    }\n"
    "    foreach ($r in $told) {\n"
    "      $at = ([datetime]'1970-01-01').AddMilliseconds($r.startedAt)\n"
    "      $agent = $all | Where-Object { $_.ProcessId -eq $r.pid -and $_.ParentProcessId -eq $r.runner -and $_.CreationDate -and [Math]::Abs(($_.CreationDate.ToUniversalTime() - $at).TotalSeconds - 29) -le 30 }\n"
    "      # (its runner's pid is another's since, and that one started it, or may have: its own start is not said)\n"
    "      if ($agent -and -not ($all | Where-Object { $_.ProcessId -eq $r.runner -and $_.Name -notlike 'stillfail-runner*.exe' -and $_.CreationDate -le $agent.CreationDate })) { $agent }\n"
    "    }\n"
    "  }\n"
    "  # Route taskkill stderr inside cmd.exe so Windows PowerShell 5.1 under $ErrorActionPreference='Stop' never aborts on an already-exited PID.\n"
    "  # (Looked for again until none is there: one may be started as the others end.)\n"
    "  $rDeadline = (Get-Date).AddSeconds(5)\n"
    "  do {\n"
    "    $rLeft = @(& $runners)\n"
    "    $rLeft | ForEach-Object { & cmd.exe /c \"taskkill.exe /PID $($_.ProcessId) /T /F >nul 2>&1\" }\n"
    "    if ($rLeft.Count -gt 0) { Start-Sleep -Milliseconds 250 }\n"
    "  } while ($rLeft.Count -gt 0 -and (Get-Date) -lt $rDeadline)\n"
    "  $rLeft = @(& $runners)\n"
    "  if ($rLeft.Count -gt 0) {\n"
    "    $rpids = ($rLeft | ForEach-Object { \"$($_.Name)($($_.ProcessId))\" }) -join ', '\n"
    "    [Console]::Error.WriteLine(\"stillfail uninstall: some runner processes did not exit in time: $rpids\")\n"
    "  }\n"
    "  if ($left.Count -gt 0 -or $rLeft.Count -gt 0) { exit 1 }\n"
    "  # its command (install.ps1's InstallCli / legacy WriteCmd): where it runs this release\n"
    "  $cmd = Join-Path $bin \"$product.cmd\"\n"
    "  if (Test-Path -LiteralPath $cmd) {\n"
    "    $runs = Get-Content -Raw -LiteralPath $cmd -ErrorAction SilentlyContinue\n"
    "    if ($runs -and ($runs.Contains($app) -or $runs.Contains(\"%USERPROFILE%\\.$product\\app\"))) { Remove-Item -LiteralPath $cmd -Force -ErrorAction SilentlyContinue }\n"
    "  }\n"
    "  $exe = Join-Path $bin \"$product.exe\"\n"
    "  $sidecar = Join-Path $bin \"$product.app\"\n"
    "  $ownsExe = $false\n"
    "  if (Test-Path -LiteralPath $sidecar) {\n"
    "    $target = Get-Content -Raw -LiteralPath $sidecar -ErrorAction SilentlyContinue\n"
    "    if ($target -and $target.Trim().TrimEnd('\\', '/').Equals($app.TrimEnd('\\', '/'), [StringComparison]::OrdinalIgnoreCase)) { $ownsExe = $true }\n"
    "  } elseif (-not $apart) {\n"
    "    $ownsExe = $true\n"
    "  }\n"
    "  if ($ownsExe) {\n"
    "    Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue\n"
    "    Get-ChildItem -LiteralPath $bin -Filter \"$product.exe.old*\" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue\n"
    "    if (Test-Path -LiteralPath $exe) {\n"
    "      Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue\n"
    "      if (Test-Path -LiteralPath $exe) {\n"
    "        $moved = Join-Path $env:TEMP \"$product-uninstalled-$PID.exe\"\n"
    "        try { Move-Item -LiteralPath $exe -Destination $moved -Force -ErrorAction Stop } catch { $moved = \"$exe.old-$PID\"; Move-Item -LiteralPath $exe -Destination $moved -Force -ErrorAction SilentlyContinue }\n"
    "        if (Test-Path -LiteralPath $moved) {\n"
    "          $q = $moved.Replace(\"'\", \"''\")\n"
    "          $rm = 'for ($i = 0; $i -lt 50; $i++) { Remove-Item -LiteralPath ''' + $q + ''' -Force -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath ''' + $q + ''')) { break }; Start-Sleep -Milliseconds 100 }'\n"
    "          $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($rm))\n"
    "          Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -ArgumentList '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null\n"
    "        }\n"
    "      }\n"
    "    }\n"
    "  }\n"
    "  if (-not $kept.bin -and (Test-Path -LiteralPath $bin) -and -not (Get-ChildItem -Force -LiteralPath $bin)) {\n"
    "    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')\n"
    "    if ($userPath -and (($userPath -split ';') -contains $bin)) {\n"
    "      [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';') | Where-Object { $_ -and $_ -ne $bin }) -join ';'), 'User')\n"
    "    }\n"
    "    Remove-Item -LiteralPath $bin -Force -ErrorAction SilentlyContinue\n"
    "  }\n"
    "  # (out of the release: this script and its command are in it)\n"
    "  Set-Location $env:TEMP\n"
    "  if ($purge) {\n"
    "    Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue\n"
    "    Write-Host \"stillfail: uninstalled, $full removed\"\n"
    "  } else {\n"
    "    foreach ($part in @('app', 'app.failed', 'app.before-replace', 'bundled', 'node', 'helper', 'run', 'windows.json')) {\n"
    "      Remove-Item -LiteralPath (Join-Path $full $part) -Recurse -Force -ErrorAction SilentlyContinue\n"
    "    }\n"
    "    Get-ChildItem -LiteralPath $full -Directory -Filter 'app.old*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue\n"
    "    if (Test-Path -LiteralPath $full) { New-Item -ItemType File -Force (Join-Path $full 'uninstalled') | Out-Null }\n"
    "    Write-Host \"stillfail: uninstalled; chats, memory and secrets kept in $full\"\n"
    "  }\n"
    "  exit 0\n"
    "}\n";

// PowerShell's command line that runs it on `data` (UTF-8, the station's data directory: %USERPROFILE%\.stillfail or
// \.monoid): -EncodedCommand (UTF-16LE, base64), so the path goes in as a value whatever it holds, never as words of a
// command line. malloc'd; NULL for no data.
static char *station_uninstall_command(const char *data) {
  if (!data || !*data) return NULL;
  // the script: the path between PowerShell's single quotes (each one in it doubled), then the function, then its call
  size_t n = strlen(data), q = 0;
  for (size_t i = 0; i < n; i++) q += data[i] == '\'';
  const char *head = "$data = '", *mid = "'\n", *tail = "Uninstall $false\n";
  size_t sn = strlen(head) + n + q + strlen(mid) + sizeof station_uninstall_ps - 1 + strlen(tail);
  char *script = (char *)malloc(sn + 1);
  if (!script) return NULL;
  char *p = script;
  memcpy(p, head, strlen(head)), p += strlen(head);
  for (size_t i = 0; i < n; i++) {
    *p++ = data[i];
    if (data[i] == '\'') *p++ = '\'';
  }
  memcpy(p, mid, strlen(mid)), p += strlen(mid);
  memcpy(p, station_uninstall_ps, sizeof station_uninstall_ps - 1), p += sizeof station_uninstall_ps - 1;
  memcpy(p, tail, strlen(tail)), p += strlen(tail);
  *p = 0;
  // UTF-8 to UTF-16LE (a code point past the BMP as its pair)
  unsigned char *u = (unsigned char *)malloc(sn * 4 + 4);
  size_t un = 0;
  if (!u) {
    free(script);
    return NULL;
  }
  for (const unsigned char *s = (const unsigned char *)script; *s;) {
    unsigned int c = *s++;
    int more = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC0 ? 1 : 0;
    c &= more == 3 ? 0x07 : more == 2 ? 0x0F : more == 1 ? 0x1F : 0x7F;
    for (; more > 0 && (*s & 0xC0) == 0x80; more--) c = (c << 6) | (*s++ & 0x3F);
    if (c >= 0x10000) {
      c -= 0x10000;
      unsigned int hi = 0xD800 + (c >> 10), lo = 0xDC00 + (c & 0x3FF);
      u[un++] = (unsigned char)hi, u[un++] = (unsigned char)(hi >> 8);
      u[un++] = (unsigned char)lo, u[un++] = (unsigned char)(lo >> 8);
    } else {
      u[un++] = (unsigned char)c, u[un++] = (unsigned char)(c >> 8);
    }
  }
  free(script);
  static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const char *cmd = "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";
  char *out = (char *)malloc(strlen(cmd) + (un + 2) / 3 * 4 + 1);
  if (!out) {
    free(u);
    return NULL;
  }
  char *o = out + strlen(cmd);
  memcpy(out, cmd, strlen(cmd));
  for (size_t i = 0; i < un; i += 3) {
    unsigned int v = (unsigned int)u[i] << 16 | (i + 1 < un ? (unsigned int)u[i + 1] << 8 : 0) | (i + 2 < un ? u[i + 2] : 0);
    *o++ = b64[v >> 18 & 63];
    *o++ = b64[v >> 12 & 63];
    *o++ = i + 1 < un ? b64[v >> 6 & 63] : '=';
    *o++ = i + 2 < un ? b64[v & 63] : '=';
  }
  *o = 0;
  free(u);
  return out;
}
#endif
