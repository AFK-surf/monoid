# e2e.ps1 <part> in the session of an ordinary administrator, whose token is split in two
param([string]$part)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
if ($env:ZZ_ARCH -eq 'arm64') { $env:ZZ_HOW = 'auto'; . (Join-Path $PSScriptRoot 'session-arm.ps1') } else { . (Join-Path $PSScriptRoot 'session.ps1') }
$in = SignIn; "machine: signed in as an ordinary administrator: $in"; if (-not $in) { "$(Sessions)"; Windows; Get-WinEvent -LogName 'Microsoft-Windows-TerminalServices-RemoteConnectionManager/Operational','Microsoft-Windows-TerminalServices-LocalSessionManager/Operational','Microsoft-Windows-TerminalServices-RDPClient/Operational' -MaxEvents 25 -ErrorAction SilentlyContinue | ForEach-Object { "      $($_.TimeCreated.ToString('HH:mm:ss')) $($_.Id) $($_.Message -replace '\s+', ' ')" }; exit 1 }
$ws = 'C:\zzws'; New-Item -ItemType Directory $ws | Out-Null; Copy-Item zz, rel $ws -Recurse; & icacls.exe $ws /grant '*S-1-5-32-545:(OI)(CI)RX' /T /Q | Out-Null
As 'Limited' 'New-Item -ItemType Directory "$env:USERPROFILE\zzt" | Out-Null; whoami; "$env:USERPROFILE"' | ForEach-Object { "      $_" }
As 'Highest' "`$env:RUNNER_TEMP = `"`$env:USERPROFILE\zzt`"; `$env:GITHUB_WORKSPACE = '$ws'; `$env:ZZ_ARCH = '$env:ZZ_ARCH'; Set-Location '$ws'; & '$ws\zz\e2e.ps1' '$ws\zz' '$part'" 1380
"      ended with $asCode"; if ($asCode -ne '0') { exit 1 }
