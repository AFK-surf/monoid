$ErrorActionPreference = 'Continue'; $ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'session.ps1')
$in = SignIn; "machine: signed in: $in"; "$(Sessions)"
if ($in) { Start-Sleep 5; As 'Limited' 'whoami; whoami /groups | Select-String "Mandatory|S-1-5-32-544"; (Get-Process -Id $PID).SessionId'; As 'Highest' 'whoami /groups | Select-String "Mandatory"'; Start-Sleep 20; "$(Sessions)"; As 'Limited' '"still there"' } else { exit 1 }
