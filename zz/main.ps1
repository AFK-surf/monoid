$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'session.ps1')
$in = SignIn; "machine: signed in: $in"; if (-not $in) { Sessions; exit 1 }
$ws = 'C:\zzws'; New-Item -ItemType Directory $ws | Out-Null; Copy-Item zz\ui.ps1, o\setup.exe $ws; & icacls.exe $ws /grant '*S-1-5-32-545:(OI)(CI)RX' /T /Q | Out-Null
$make = {
  '$h = $env:USERPROFILE; New-Item -ItemType Directory -Force "$h\.stillfail\app", "$env:LOCALAPPDATA\Programs\zzapp" | Out-Null'
  'Set-Content "$h\.stillfail\app\kept.txt" kept; Copy-Item C:\zzws\setup.exe "$env:LOCALAPPDATA\Programs\zzapp\Uninstall still.fail.exe"; Set-Content "$env:LOCALAPPDATA\Programs\zzapp\setup.env" "APP_ID=fail.still.desktop`nAPP_NAME=still.fail`nEXE=stillfail`nDIR=zzapp`n"'
  'Remove-Item "$h\.stillfail\uninstalled" -ErrorAction SilentlyContinue'
}
$look = '"task: $([bool](Get-ScheduledTask "still.fail station" -ErrorAction SilentlyContinue)); release: $(Test-Path "$env:USERPROFILE\.stillfail\app\kept.txt"); app: $(Test-Path "$env:LOCALAPPDATA\Programs\zzapp")"'
$bad = 0
foreach ($level in 'Highest', 'Limited') {
  "## station installed at $level, app uninstalled by its own program without the rights"
  As $level (((& $make) -join "`n") + "`nRegister-ScheduledTask 'still.fail station' -Force -Action (New-ScheduledTaskAction -Execute cmd.exe -Argument `"/c rem `$h\.stillfail`") -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $level) | Out-Null")
  $said = As 'Limited' ("& C:\zzws\ui.ps1 $level`n" + $look) 150; $said | ForEach-Object { "      $_" }
  $all = $said -join "`n"; $warned = $all -match 'uninstall' -and $all -match 'administrator|管理员'
  $want = if ($level -eq 'Highest') { $warned -and $all -match 'task: True; release: True; app: False' } else { -not $warned -and $all -match 'task: False; release: False; app: False' }
  if ($want) { "  ok   $level" } else { "  FAIL $level"; $bad++ }
  As 'Highest' 'Unregister-ScheduledTask "still.fail station" -Confirm:$false -ErrorAction SilentlyContinue' | Out-Null
}
"$bad failed"; exit $bad
