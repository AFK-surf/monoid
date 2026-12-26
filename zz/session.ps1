# A sign-in of an ordinary administrator (a token split in two), on a CI runner: made here, signed in over RDP to itself.
# Sets $User, $Pass; `As <level> <script> [seconds]` runs PowerShell lines in that session and gives what it said.
$User = 'zzperson'; $Pass = 'Zz-' + [guid]::NewGuid().ToString('N').Substring(0, 16) + '!a9'
function Sessions { (& query.exe session 2>&1 | Out-String) }
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class ZzW { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
static string T(IntPtr h) { var s = new StringBuilder(300); GetWindowText(h, s, 300); return s.ToString(); }
public static List<string> All() { var r = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { uint pid; GetWindowThreadProcessId(h, out pid); r.Add(pid + " '" + T(h) + "'"); EnumChildWindows(h, (c, m) => { var t = T(c); if (t != "") r.Add("    " + t.Replace("\r", " ").Replace("\n", " ")); return true; }, IntPtr.Zero); } return true; }, IntPtr.Zero); return r; } }
'@
function Windows { Write-Host "      windows seen from session $((Get-Process -Id $PID).SessionId):"; [ZzW]::All() | Select-Object -First 60 | ForEach-Object { Write-Host "        $_" }; try { Add-Type -AssemblyName System.Drawing, System.Windows.Forms; $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $m = New-Object Drawing.Bitmap $b.Width, $b.Height; $g = [Drawing.Graphics]::FromImage($m); $g.CopyFromScreen(0, 0, 0, 0, $m.Size); $m.Save((Join-Path $env:RUNNER_TEMP 'zz.png')) } catch { Write-Host "      no picture: $_" } }
function SignIn {
  $sec = ConvertTo-SecureString $Pass -AsPlainText -Force
  New-LocalUser -Name $User -Password $sec -PasswordNeverExpires | Out-Null
  Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $User; try { Add-LocalGroupMember -SID 'S-1-5-32-555' -Member $User } catch {}
  $ts = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
  Set-ItemProperty $ts fDenyTSConnections 0; Set-ItemProperty "$ts\WinStations\RDP-Tcp" UserAuthentication 0; Set-ItemProperty "$ts\WinStations\RDP-Tcp" SecurityLayer 0
  $oobe = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE'; New-Item $oobe -Force | Out-Null; Set-ItemProperty $oobe DisablePrivacyExperience 1
  Set-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' EnableFirstLogonAnimation 0 -ErrorAction SilentlyContinue
  Start-Service TermService -ErrorAction SilentlyContinue; Enable-NetFirewallRule -DisplayGroup 'Remote Desktop' -ErrorAction SilentlyContinue
  $c = 'HKCU:\Software\Microsoft\Terminal Server Client'; New-Item $c -Force | Out-Null; Set-ItemProperty $c AuthenticationLevelOverride 0 -Type DWord
  New-Item "$c\LocalDevices" -Force | Out-Null; Set-ItemProperty "$c\LocalDevices" '127.0.0.2' 0x4c -Type DWord
  & cmdkey.exe /generic:TERMSRV/127.0.0.2 /user:"$env:COMPUTERNAME\$User" /pass:$Pass | Out-Null
  $rdp = Join-Path $env:RUNNER_TEMP 'zz.rdp'
  Set-Content $rdp "full address:s:127.0.0.2`nusername:s:$env:COMPUTERNAME\$User`nauthentication level:i:0`nprompt for credentials:i:0`nenablecredsspsupport:i:1`nscreen mode id:i:1`ndesktopwidth:i:1024`ndesktopheight:i:768`nredirectclipboard:i:0`nredirectprinters:i:0`naudiomode:i:2"
  # (no .rdp file by default: opening one asks about its publisher first)
  $arg = if ($env:ZZ_MODE -eq 'file') { "`"$rdp`"" } else { '/v:127.0.0.2 /w:1024 /h:768' }
  if ($env:ZZ_MODE -eq 'direct') { Start-Process mstsc.exe -ArgumentList $arg } else {
  # (a client Windows has one person at it at a time: whose session this is steps back from the screen)
  if ((Get-CimInstance Win32_OperatingSystem).ProductType -eq 1) { & tsdiscon.exe ((Get-Process -Id $PID).SessionId); Start-Sleep 3 }
  $a = New-ScheduledTaskAction -Execute mstsc.exe -Argument $arg
  Register-ScheduledTask 'zz rdp' -Action $a -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest) -Force | Out-Null; Start-ScheduledTask 'zz rdp' }
  for ($i = 0; $i -lt 40; $i++) { Start-Sleep 2; if ($i -in 6, 14, 26 -and -not (Get-Process mstsc -ErrorAction SilentlyContinue)) { Write-Host "      no connection there: made again"; Start-Process mstsc.exe -ArgumentList $arg }; if ((Sessions) -match "$User\s+\d+\s+Active") { return $true } }
  return $false
}
function As([string]$level, [string]$lines, [int]$seconds = 60) {
  $n = [guid]::NewGuid().ToString('N'); $d = 'C:\zz'; New-Item -ItemType Directory -Force $d | Out-Null; & icacls.exe $d /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  [IO.File]::WriteAllText("$d\$n.ps1", "`$ErrorActionPreference = 'Continue'`n& {`n$lines`n} *> '$d\$n.txt'; Set-Content '$d\$n.done.new' `"`$LASTEXITCODE`"; Move-Item '$d\$n.done.new' '$d\$n.done'", (New-Object Text.UTF8Encoding($true)))
  Register-ScheduledTask "zz as $n" -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File $d\$n.ps1") -Principal (New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$User" -LogonType Interactive -RunLevel $level) -Force | Out-Null
  Start-ScheduledTask "zz as $n"
  for ($i = 0; $i -lt $seconds * 2 -and -not (Test-Path "$d\$n.done"); $i++) { Start-Sleep -Milliseconds 500 }
  $script:asCode = if (Test-Path "$d\$n.done") { (Get-Content "$d\$n.done" -Raw).Trim() } else { 'not ended' }
  if (Test-Path "$d\$n.txt") { Get-Content "$d\$n.txt" }
  Unregister-ScheduledTask "zz as $n" -Confirm:$false
}
