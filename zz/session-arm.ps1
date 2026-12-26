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
  # (the runner's own first sign-in is asked about privacy over the whole screen: the client's window is under it)
  $oobeIs = 'WWAHost', 'UserOOBEBroker', 'CloudExperienceHostBroker', 'msoobe', 'FirstLogonAnim', 'oobenetworkconnectionflow'
  Write-Host "      in session $((Get-Process -Id $PID).SessionId): $((Get-Process | Where-Object { $_.SessionId -eq (Get-Process -Id $PID).SessionId } | ForEach-Object { $_.Name } | Sort-Object -Unique) -join ' ')"
  Shot 'before'; Get-Process $oobeIs -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "      ending $($_.Name)"; Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }; Start-Sleep 3; Shot 'cleared'
  if ($env:ZZ_HOW -eq 'auto') {
    # The console signs this person in by itself once the runner's own session steps back from it: no RDP, nobody to ask.
    $wl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'; $was = Get-ItemProperty $wl
    Write-Host "      Winlogon had: auto '$($was.AutoAdminLogon)' force '$($was.ForceAutoLogon)' user '$($was.DefaultUserName)' domain '$($was.DefaultDomainName)' count '$($was.AutoLogonCount)' password there $([bool]$was.DefaultPassword)"
    Remove-ItemProperty $wl AutoLogonCount -ErrorAction SilentlyContinue
    foreach ($v in @(('AutoAdminLogon', '1'), ('ForceAutoLogon', '1'), ('DefaultUserName', $User), ('DefaultDomainName', $env:COMPUTERNAME), ('DefaultPassword', $Pass))) { Set-ItemProperty $wl $v[0] $v[1] -Type String }
    $id = (Get-Process -Id $PID).SessionId
    for ($try = 1; $try -le 3; $try++) {
      $o = & tsdiscon.exe $id 2>&1 | Out-String; Write-Host "      try $try, tsdiscon of session ${id}: exit $LASTEXITCODE $o"
      for ($i = 0; $i -lt 20; $i++) { Start-Sleep 2; if ($i -in 0, 2, 5, 10, 19) { Write-Host (Sessions) }; if ((Sessions) -match "$User\s+\d+\s+Active") { return $true } }
      Get-Process LogonUI -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "      LogonUI in session $($_.SessionId)" }
    }
    Set-ItemProperty $wl DefaultPassword ''; return $false
  }
  if ($env:ZZ_HOW -ne 'disc') { [ZzK]::To((Get-Process -Id $PID), @(0x1B, 0x1B)); Start-Sleep 1; Shot 'esc' }
  if ($env:ZZ_MODE -eq 'direct') { Start-Process mstsc.exe -ArgumentList $arg } else {
  if ($env:ZZ_HOW -eq 'disc') { Write-Host (Sessions); $id = (Get-Process -Id $PID).SessionId; Write-Host "      stepping back from session $id"; $o = & tsdiscon.exe $id 2>&1 | Out-String; Write-Host "      tsdiscon: exit $LASTEXITCODE $o"; Start-Sleep 5; Write-Host (Sessions) }
  $a = New-ScheduledTaskAction -Execute mstsc.exe -Argument $arg
  Register-ScheduledTask 'zz rdp' -Action $a -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest) -Force | Out-Null; Start-ScheduledTask 'zz rdp' }
  $keys = @{ enter = @(0x0D); left = @(0x25, 0x0D); tab = @(0x09, 0x0D); y = @(0x59) }
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep 2; if ($i -in 1, 3, 4, 5, 6, 8, 10, 12, 14, 18, 25) { Shot "t$i"; Write-Host ($(Sessions) -replace '(?m)^\s*(services|rdp-tcp\s+65|31c5).*$', '') }
    if ($env:ZZ_HOW -ne 'disc' -and $i -in 6, 8, 10, 12) { [ZzK]::To((Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1), $keys[$env:ZZ_HOW]); Write-Host "      pressed $env:ZZ_HOW" }
    if ($i -eq 20 -and -not (Get-Process mstsc -ErrorAction SilentlyContinue)) { Write-Host '      made again'; Start-Process mstsc.exe -ArgumentList $arg }
    if ((Sessions) -match "$User\s+\d+\s+Active") { Shot 'in'; return $true } }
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

Add-Type -TypeDefinition @"
using System; using System.Diagnostics; using System.Threading; using System.Runtime.InteropServices;
public class ZzK { [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int n); [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
[DllImport("user32.dll")] static extern uint MapVirtualKey(uint k, uint t);
public static void To(Process p, int[] keys) { if (p == null) return; var h = p.MainWindowHandle; ShowWindow(h, 9); keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); SetForegroundWindow(h); Thread.Sleep(300);
foreach (var k in keys) { var s = (byte)MapVirtualKey((uint)k, 0); keybd_event((byte)k, s, 0, UIntPtr.Zero); Thread.Sleep(60); keybd_event((byte)k, s, 2, UIntPtr.Zero); Thread.Sleep(250); } } }
"@
function Shot([string]$n) { try { Add-Type -AssemblyName System.Drawing, System.Windows.Forms; $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $m = New-Object Drawing.Bitmap $b.Width, $b.Height; $g = [Drawing.Graphics]::FromImage($m); $g.CopyFromScreen(0, 0, 0, 0, $m.Size); New-Item -ItemType Directory -Force 'C:\shots' | Out-Null; $m.Save("C:\shots\$env:ZZ_HOW-$n.png") } catch { Write-Host "      no picture $n" } }
