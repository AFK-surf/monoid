$ErrorActionPreference = 'Continue'
$state = '@RUN@\elevation.json'
$windowsJson = '@DATA@\windows.json'
function WriteAtom([string]$path, [string]$content) {
  $tmp = $path + '.tmp.' + $PID
  [IO.File]::WriteAllText($tmp, $content, [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmp -Destination $path -Force
}
function Note([hashtable]$s) {
  $s.want = $true
  $s.at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  WriteAtom $state ($s | ConvertTo-Json -Compress)
}
function Keep([bool]$admin) {
  $kept = [ordered]@{}
  try { (Get-Content -Raw -LiteralPath $windowsJson | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $kept[$_.Name] = $_.Value } } catch {}
  if ($admin) { $kept.admin = $true } else { $kept.Remove('admin') }
  if ($kept.Count -gt 0) { WriteAtom $windowsJson ($kept | ConvertTo-Json) }
  else { Remove-Item -LiteralPath $windowsJson -ErrorAction SilentlyContinue }
}
function Level([string]$task, [string]$level) {
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  Set-ScheduledTask -TaskName $task -Principal (New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel $level) -ErrorAction Stop | Out-Null
}
$run = '@RUN@'
$app = '@APP@'
$task = 'monoid station'
function Said { try { Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json } catch { $null } }
function Ask([int]$launcher, [string]$op) {
  try {
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', ('stillfail-launcher-' + $launcher), [System.IO.Pipes.PipeDirection]::Out)
    $pipe.Connect(5000)
    $line = [Text.Encoding]::UTF8.GetBytes('{"op":"' + $op + '"}' + [char]10)
    $pipe.Write($line, 0, $line.Length); $pipe.Flush(); $pipe.Dispose(); return $true
  } catch { return $false }
}
$ours = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($app) -and $_.Name -in 'node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe' } }
function Restart {
  $said = Said; $station = $null
  if ($said -and $said.pid) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$said.pid) -ErrorAction SilentlyContinue; if ($p -and $p.Name -like 'stillfail-station*') { $station = $p } }
  if ($station -and $said.drain -eq 1) { Remove-Item (Join-Path $run 'drained') -ErrorAction SilentlyContinue; if (Ask $station.ProcessId 'drain') { $deadline = (Get-Date).AddSeconds(630); while ((Get-Date) -lt $deadline -and -not (Test-Path (Join-Path $run 'drained')) -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue)) { Start-Sleep 1 } } }
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  & $ours | Where-Object { $_.Name -eq 'stillfail-station-w.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($station) { Stop-Process -Id $station.ProcessId -Force -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(30); while ((& $ours) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $started = if ($said) { $said.startedAt } else { $null }
  Start-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(180)
  while ((Get-Date) -lt $deadline) { Start-Sleep 1; $now = Said; if ($now -and $now.startedAt -ne $started -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue)) { return $true } }
  return $false
}
if (-not (Restart)) { try { Level $task 'Limited' } catch {}; Keep $false; Note @{ failed = 'notStarted' }; Restart | Out-Null }
try { Unregister-ScheduledTask -TaskName 'monoid station elevation' -Confirm:$false -ErrorAction Stop } catch {}
