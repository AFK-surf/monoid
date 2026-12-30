# still.fail's command line on Windows (bin/stillfail is Unix's): `uninstall`, which stillfail.cmd beside this runs here
# (a release with no stillfail-cli.exe in it is taken away too), and for a caller of its own every other command, which
# is stillfail-cli.exe's (pion/cli: RunCli below), from a clone or from an installed release (~\.stillfail\app, see
# cloud/src/install.ts's install.ps1):
#   stillfail start [--port N]                    runs the station in this window (the installed one runs at logon)
#   stillfail move <folder>                       moves this machine's own station data to <folder>\<product> (or home)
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
'Microsoft.PowerShell.Management','Microsoft.PowerShell.Utility' | ForEach-Object { Import-Module $_ }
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
  # A station installed as administrator is not this one's to take away without those rights: nothing is touched then, or
  # its task would stay with nothing to start, or the station run on with its files half gone. (Asked of Windows by
  # registering each task as it is, whatever its level: a task made as administrator is the administrators'.)
  if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    foreach ($t in $tasks) {
      try { Register-ScheduledTask -TaskName $t.TaskName -Xml (Export-ScheduledTask -TaskName $t.TaskName -ErrorAction Stop) -Force -ErrorAction Stop | Out-Null } catch {
        [Console]::Error.WriteLine("stillfail uninstall: nothing was changed. This station was installed as administrator: open PowerShell as administrator, then run $product uninstall"); exit 5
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
    Purge-StationData $full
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

function Ensure-MoveNative {
  if ('StillfailMove.Native' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace StillfailMove {
  public static class Native {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WIN32_FIND_DATAW {
      public uint dwFileAttributes;
      public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
      public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
      public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
      public uint nFileSizeHigh;
      public uint nFileSizeLow;
      public uint dwReserved0;
      public uint dwReserved1;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
      public string cFileName;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
      public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumePathNameW(string lpszFileName, StringBuilder lpszVolumePathName, uint cchBufferLength);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumeNameForVolumeMountPointW(string lpszVolumeMountPoint, StringBuilder lpszVolumeName, uint cchBufferLength);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetDriveTypeW(string lpRootPathName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumeInformationW(string lpRootPathName, StringBuilder lpVolumeNameBuffer, uint nVolumeNameSize,
      out uint lpVolumeSerialNumber, out uint lpMaximumComponentLength, out uint lpFileSystemFlags, StringBuilder lpFileSystemNameBuffer, uint nFileSystemNameSize);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetDiskFreeSpaceExW(string lpDirectoryName, out ulong lpFreeBytesAvailableToCaller, out ulong lpTotalNumberOfBytes, out ulong lpTotalNumberOfFreeBytes);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindFirstFileW(string lpFileName, out WIN32_FIND_DATAW lpFindFileData);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FindClose(IntPtr hFindFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectoryW(string lpPathName, IntPtr lpSecurityAttributes);

    public static bool CreateDirectoryExclusive(string path) {
      if (string.IsNullOrEmpty(path)) return false;
      return CreateDirectoryW(path, IntPtr.Zero);
    }

    public static bool IsMountPoint(uint tag) {
      return tag == 0xA0000003u;
    }

    public static bool IsAfUnixSocket(uint tag) {
      return tag == 0x80000023u;
    }

    public static bool IsCloudReparsePoint(string path) {
      uint attrs;
      uint tag = GetReparseTag(path, out attrs);
      return (tag == 0x8000001Au) || ((tag & 0xFFFF0FFFu) == 0x9000001Au) || ((attrs & 0x005C0000u) != 0u);
    }

    public static string GetVolumeId(string path) {
      StringBuilder mount = new StringBuilder(1024);
      if (!GetVolumePathNameW(path, mount, (uint)mount.Capacity)) return "";
      StringBuilder vol = new StringBuilder(128);
      if (!GetVolumeNameForVolumeMountPointW(mount.ToString(), vol, (uint)vol.Capacity)) return "";
      return vol.ToString();
    }

    public static bool GetVolumeInfo(string path, out uint driveType, out string fsName, out long freeBytes) {
      driveType = 0;
      fsName = "";
      freeBytes = 0;
      StringBuilder mount = new StringBuilder(1024);
      if (!GetVolumePathNameW(path, mount, (uint)mount.Capacity)) return false;
      string m = mount.ToString();
      driveType = GetDriveTypeW(m);
      uint serial, maxComp, flags;
      StringBuilder fs = new StringBuilder(64);
      if (!GetVolumeInformationW(m, null, 0, out serial, out maxComp, out flags, fs, (uint)fs.Capacity)) return false;
      fsName = fs.ToString();
      ulong avail, total, free;
      if (!GetDiskFreeSpaceExW(path, out avail, out total, out free)) return false;
      freeBytes = avail > (ulong)long.MaxValue ? long.MaxValue : (long)avail;
      return true;
    }

    public static uint GetReparseTag(string path, out uint attrs) {
      attrs = 0;
      if (string.IsNullOrEmpty(path)) return 0;
      string trimmed = path.TrimEnd('\\', '/');
      if (trimmed.Length <= 2) return 0;
      WIN32_FIND_DATAW fd;
      IntPtr h = FindFirstFileW(trimmed, out fd);
      if (h == new IntPtr(-1)) return 0;
      FindClose(h);
      attrs = fd.dwFileAttributes;
      return (fd.dwFileAttributes & 0x00000400u) != 0 ? fd.dwReserved0 : 0u;
    }

    public static string GetFinalPath(string path) {
      if (string.IsNullOrEmpty(path)) return "";
      IntPtr h = CreateFileW(path, 0x00000080u /* FILE_READ_ATTRIBUTES */, 7u, IntPtr.Zero, 3u /* OPEN_EXISTING */, 0x02000000u /* FILE_FLAG_BACKUP_SEMANTICS */, IntPtr.Zero);
      if (h == new IntPtr(-1)) return "";
      try {
        StringBuilder sb = new StringBuilder(2048);
        uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
        if (n == 0 || n >= sb.Capacity) return "";
        string res = sb.ToString();
        if (res.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + res.Substring(8);
        if (res.StartsWith(@"\\?\")) return res.Substring(4);
        return res;
      } finally {
        CloseHandle(h);
      }
    }
  }
}
'@
}

function Remove-ReparseNode([string] $p) {
  $item = Get-Item -LiteralPath $p -Force -ErrorAction Stop
  if ($item.Attributes -band [IO.FileAttributes]::ReadOnly) {
    $item.Attributes = $item.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
  }
  if ($item.PSIsContainer) {
    [IO.Directory]::Delete($p, $false)
  } else {
    [IO.File]::Delete($p)
  }
}

function Remove-TreeNoFollow([string] $p) {
  $rootItem = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if (-not $rootItem) { return }
  if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    Remove-ReparseNode $p
    return
  }
  if (-not $rootItem.PSIsContainer) {
    if ($rootItem.Attributes -band [IO.FileAttributes]::ReadOnly) {
      $rootItem.Attributes = $rootItem.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
    }
    [IO.File]::Delete($p)
    return
  }
  $stack = New-Object System.Collections.Generic.Stack[string]
  $post = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($p)
  while ($stack.Count -gt 0) {
    $curDir = $stack.Pop()
    $item = Get-Item -LiteralPath $curDir -Force -ErrorAction SilentlyContinue
    if (-not $item) { continue }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      Remove-ReparseNode $curDir
      continue
    }
    $post.Push($curDir)
    foreach ($child in @(Get-ChildItem -LiteralPath $curDir -Force -ErrorAction Stop)) {
      if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        Remove-ReparseNode $child.FullName
      } elseif ($child.PSIsContainer) {
        $stack.Push($child.FullName)
      } else {
        if ($child.Attributes -band [IO.FileAttributes]::ReadOnly) {
          $child.Attributes = $child.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
        }
        [IO.File]::Delete($child.FullName)
      }
    }
  }
  while ($post.Count -gt 0) {
    $d = $post.Pop()
    $di = Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue
    if ($di -and ($di.Attributes -band [IO.FileAttributes]::ReadOnly)) {
      $di.Attributes = $di.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
    }
    [IO.Directory]::Delete($d, $false)
  }
}

function Get-ReparseTarget([string] $p) {
  $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if (-not $item -or -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
  $t = @($item.Target) | Select-Object -First 1
  if (-not $t) { return $null }
  if ($t.StartsWith('\??\') -or $t.StartsWith('\\?\')) { $t = $t.Substring(4) }
  if ($t.StartsWith('UNC\', [StringComparison]::OrdinalIgnoreCase)) { $t = '\\' + $t.Substring(4) }
  if (-not [IO.Path]::IsPathRooted($t)) {
    $parent = Split-Path -Parent $p
    if (-not $parent) { return $null }
    $t = try { [IO.Path]::GetFullPath((Join-Path $parent $t)) } catch { return $null }
  }
  if ($t -notmatch '^[A-Za-z]:\\') { return $null }
  return $t
}

function Test-PathInText([string] $text, [string] $prefix) {
  if (-not $text -or -not $prefix) { return $false }
  $pat = '(?:^|[\s"''=])' + [regex]::Escape($prefix) + '(?:$|[\s"''\\/])'
  return [regex]::IsMatch($text, $pat, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
}

function Test-ForbiddenStationRoot([string] $checkTarget) {
  if (-not $checkTarget) { return $true }
  $normTarget = $checkTarget.TrimEnd('\', '/')
  $rootPart = try { [IO.Path]::GetPathRoot($normTarget).TrimEnd('\', '/') } catch { '' }
  if (-not $normTarget -or $normTarget -ieq $rootPart) { return $true }
  if ($env:USERPROFILE) {
    $up = try { [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/') } catch { '' }
    if ($up -and $normTarget -ieq $up) { return $true }
  }
  foreach ($sysDir in @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if (-not $sysDir) { continue }
    $norm = try { [IO.Path]::GetFullPath($sysDir).TrimEnd('\', '/') } catch { '' }
    if ($norm -and ($normTarget -ieq $norm -or ($normTarget + '\').StartsWith($norm + '\', [StringComparison]::OrdinalIgnoreCase))) {
      return $true
    }
  }
  return $false
}

function Test-StationEvidence([string] $dir) {
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $false }
  $nonEmpty = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue).Count -gt 0
  if (-not $nonEmpty) { return $true }
  foreach ($mk in @('mesh\cloud.json', 'windows.json', 'uninstalled', 'app\bin\stillfail.ps1', 'app\bin\stillfail.cmd', 'app\VERSION', 'run\station.json')) {
    if (Test-Path -LiteralPath (Join-Path $dir $mk)) { return $true }
  }
  return $false
}

function Assert-SafeStationTarget([string] $full, [string] $context) {
  $fullNorm = try { [IO.Path]::GetFullPath($full).TrimEnd('\', '/') } catch { '' }
  if (-not $fullNorm) {
    [Console]::Error.WriteLine("stillfail ${context}: invalid station data path $full"); exit 2
  }
  $fullItem = Get-Item -LiteralPath $fullNorm -Force -ErrorAction SilentlyContinue
  if (-not $fullItem -or -not ($fullItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
  $linkTarget = Get-ReparseTarget $fullNorm
  if (-not $linkTarget) {
    [Console]::Error.WriteLine("stillfail ${context}: refusing to operate on $fullNorm because its link target cannot be verified"); exit 2
  }
  if (-not (Test-Path -LiteralPath $linkTarget -PathType Container)) {
    [Console]::Error.WriteLine("stillfail ${context}: refusing to operate on $fullNorm because its target $linkTarget is unreachable; keeping junction untouched"); exit 2
  }
  Ensure-MoveNative
  $resolved = [StillfailMove.Native]::GetFinalPath($linkTarget)
  if (-not $resolved) {
    [Console]::Error.WriteLine("stillfail ${context}: refusing to operate on $fullNorm because physical path for $linkTarget cannot be resolved"); exit 2
  }
  $checkTarget = $resolved.TrimEnd('\', '/')
  $leaf = Split-Path -Leaf $fullNorm
  $product = $leaf.TrimStart('.')
  if (-not $product) { $product = 'stillfail' }
  $badTarget = Test-ForbiddenStationRoot $checkTarget
  $targetLeaf = Split-Path -Leaf $checkTarget
  $hasProductLeaf = ($targetLeaf -ieq $product -or $targetLeaf -ieq ".$product")
  $hasEvidence = Test-StationEvidence $checkTarget
  if ($badTarget -or -not $hasProductLeaf -or -not $hasEvidence) {
    [Console]::Error.WriteLine("stillfail ${context}: refusing to operate on link target $checkTarget (not a verified $product station directory)"); exit 2
  }
  return $checkTarget
}

function Purge-StationData([string] $full) {
  $fullItem = Get-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue
  if (-not $fullItem) { return }
  if ($fullItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    $checkTarget = Assert-SafeStationTarget $full 'uninstall'
    if ($checkTarget -and (Test-Path -LiteralPath $checkTarget)) {
      Remove-TreeNoFollow $checkTarget
    }
    Remove-ReparseNode $full
  } else {
    Remove-TreeNoFollow $full
  }
}

function Set-PrivateAcl([string] $dir) {
  $acl = [IO.Directory]::GetAccessControl($dir)
  $acl.SetAccessRuleProtection($true, $false)
  $meSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $sysSid = New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'
  $admSid = New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'
  $allowedSids = @($meSid.Value, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
    if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
    if ($rule.IdentityReference.Value -notin $allowedSids) {
      $acl.RemoveAccessRule($rule) | Out-Null
    }
  }
  $flags = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $prop = [Security.AccessControl.PropagationFlags]::None
  $ctrl = [Security.AccessControl.FileSystemRights]::FullControl
  $allow = [Security.AccessControl.AccessControlType]::Allow
  foreach ($sid in @($meSid, $sysSid, $admSid)) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, $ctrl, $flags, $prop, $allow)))
  }
  [IO.Directory]::SetAccessControl($dir, $acl)
}

function Set-PrivateAclTree([string] $root) {
  Set-PrivateAcl $root
  $meSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $allowedSids = @($meSid.Value, 'S-1-5-18', 'S-1-5-32-544')
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    $d = $stack.Pop()
    foreach ($child in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction Stop)) {
      if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      $cAcl = if ($child.PSIsContainer) { [IO.Directory]::GetAccessControl($child.FullName) } else { [IO.File]::GetAccessControl($child.FullName) }
      $dirty = $cAcl.AreAccessRulesProtected
      if ($dirty) { $cAcl.SetAccessRuleProtection($false, $false) }
      foreach ($rule in @($cAcl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        if ($rule.IdentityReference.Value -notin $allowedSids) {
          $cAcl.RemoveAccessRule($rule) | Out-Null
          $dirty = $true
        }
      }
      if ($dirty) {
        if ($child.PSIsContainer) { [IO.Directory]::SetAccessControl($child.FullName, $cAcl) } else { [IO.File]::SetAccessControl($child.FullName, $cAcl) }
      }
      if ($child.PSIsContainer) { $stack.Push($child.FullName) }
    }
  }
}

function Query-Win32Processes([int[]] $pids) {
  if ($env:STILLFAIL_MOVE_FAIL_PROC_QUERY -eq '1') { throw 'process query failed (simulated)' }
  if (-not $pids -or $pids.Count -eq 0) { return @() }
  if (-not ('System.Management.ManagementObjectSearcher' -as [type])) {
    Add-Type -AssemblyName System.Management
  }
  $toObj = {
    param($mo)
    $cdRaw = $mo['CreationDate']
    $cd = if ($cdRaw) { try { [Management.ManagementDateTimeConverter]::ToDateTime([string]$cdRaw) } catch { $null } } else { $null }
    [pscustomobject]@{
      ProcessId = [int]$mo['ProcessId']
      ParentProcessId = [int]$mo['ParentProcessId']
      Name = [string]$mo['Name']
      ExecutablePath = [string]$mo['ExecutablePath']
      CommandLine = [string]$mo['CommandLine']
      CreationDate = $cd
    }
  }
  $uniquePids = @($pids | Where-Object { $_ -gt 0 } | Select-Object -Unique)
  if ($uniquePids.Count -eq 0) { return @() }
  $out = New-Object System.Collections.Generic.List[object]
  try {
    for ($i = 0; $i -lt $uniquePids.Count; $i += 25) {
      $end = [Math]::Min($i + 24, $uniquePids.Count - 1)
      $chunk = $uniquePids[$i..$end]
      $where = ($chunk | ForEach-Object { "ProcessId=$_" }) -join ' OR '
      $searcher = New-Object System.Management.ManagementObjectSearcher("SELECT ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate FROM Win32_Process WHERE $where")
      $results = $null
      try {
        $results = $searcher.Get()
        foreach ($mo in $results) {
          $out.Add((& $toObj $mo))
        }
      } finally {
        if ($results) { $results.Dispose() }
        $searcher.Dispose()
      }
    }
    return $out.ToArray()
  } catch {
    # Batched query failed: fall back once to full scan filtered in memory; rethrow if that also fails (fail-closed).
    $pidSet = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($p in $uniquePids) { $null = $pidSet.Add([int]$p) }
    $fallback = New-Object System.Collections.Generic.List[object]
    $searcher = New-Object System.Management.ManagementObjectSearcher('SELECT ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate FROM Win32_Process')
    $results = $null
    try {
      $results = $searcher.Get()
      foreach ($mo in $results) {
        if ($pidSet.Contains([int]$mo['ProcessId'])) {
          $fallback.Add((& $toObj $mo))
        }
      }
    } finally {
      if ($results) { $results.Dispose() }
      $searcher.Dispose()
    }
    return $fallback.ToArray()
  }
}

function Get-DirBytes([string] $root) {
  [long]$sum = 0
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { return 0 }
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    $d = $stack.Pop()
    foreach ($child in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)) {
      if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      if ($child.PSIsContainer) { $stack.Push($child.FullName) }
      else { $sum += [long]$child.Length }
    }
  }
  return $sum
}

function Get-TreeInventory([string] $root) {
  $files = New-Object 'System.Collections.Generic.Dictionary[string, long]' ([StringComparer]::OrdinalIgnoreCase)
  $links = New-Object System.Collections.Generic.List[object]
  $prefix = $root.TrimEnd('\', '/') + '\'
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    $d = $stack.Pop()
    foreach ($child in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction Stop)) {
      if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        [uint32]$attrs = 0
        $tag = [StillfailMove.Native]::GetReparseTag($child.FullName, [ref]$attrs)
        if ([StillfailMove.Native]::IsAfUnixSocket($tag)) { continue }
        $rel = $child.FullName.Substring($prefix.Length)
        $tgt = Get-ReparseTarget $child.FullName
        $links.Add([pscustomobject]@{
          Rel = $rel
          Target = $tgt
          IsDir = [bool]$child.PSIsContainer
          IsJunction = [StillfailMove.Native]::IsMountPoint($tag)
        })
        continue
      }
      if ($child.PSIsContainer) { $stack.Push($child.FullName) }
      else {
        $rel = $child.FullName.Substring($prefix.Length)
        $files[$rel] = [long]$child.Length
      }
    }
  }
  return [pscustomobject]@{ Files = $files; Links = $links }
}

function Test-SameLinkTarget([string] $a, [string] $b) {
  if (-not $a -or -not $b) { return $false }
  if ($a.TrimEnd('\', '/') -ieq $b.TrimEnd('\', '/')) { return $true }
  $fa = [StillfailMove.Native]::GetFinalPath($a)
  $fb = [StillfailMove.Native]::GetFinalPath($b)
  if ($fa -and $fb -and ($fa.TrimEnd('\', '/') -ieq $fb.TrimEnd('\', '/'))) { return $true }
  return $false
}

function Remap-LinkTarget([string] $target, [string] $oldBase, [string] $oldReal, [string] $newBase) {
  if (-not $target) { return $null }
  if ($target -ieq $oldBase -or ($target + '\').StartsWith($oldBase + '\', [StringComparison]::OrdinalIgnoreCase)) {
    return $newBase + $target.Substring($oldBase.Length)
  }
  if ($oldReal -and ($target -ieq $oldReal -or ($target + '\').StartsWith($oldReal + '\', [StringComparison]::OrdinalIgnoreCase))) {
    return $newBase + $target.Substring($oldReal.Length)
  }
  if ($oldReal) {
    $resolved = [StillfailMove.Native]::GetFinalPath($target)
    if ($resolved -and ($resolved -ieq $oldReal -or ($resolved + '\').StartsWith($oldReal + '\', [StringComparison]::OrdinalIgnoreCase))) {
      return $newBase + $resolved.Substring($oldReal.Length)
    }
  }
  return $target
}

function Remap-InternalLinks([string] $root, [string] $oldBase, [string] $oldReal, [string] $newBase, [string] $nonce, [System.Collections.Generic.List[object]] $remappedLog) {
  $inv = Get-TreeInventory $root
  foreach ($lk in $inv.Links) {
    if (-not $lk.Target) { throw "unresolvable internal link: $($lk.Rel)" }
    $mapped = Remap-LinkTarget $lk.Target $oldBase $oldReal $newBase
    if ($mapped -ieq $lk.Target) { continue }
    $fullLink = Join-Path $root $lk.Rel
    $backupRel = "$($lk.Rel).sf-remap-$nonce"
    $backup = Join-Path $root $backupRel
    if ($lk.IsDir) {
      [IO.Directory]::Move($fullLink, $backup)
    } else {
      [IO.File]::Move($fullLink, $backup)
    }
    $entry = [pscustomobject]@{ Rel = $lk.Rel; BackupRel = $backupRel; OldTarget = $lk.Target; IsJunction = $lk.IsJunction; IsDir = $lk.IsDir }
    $remappedLog.Add($entry)
    try {
      if ($lk.IsJunction) {
        New-Item -ItemType Junction -Path $fullLink -Target $mapped -ErrorAction Stop | Out-Null
      } else {
        New-Item -ItemType SymbolicLink -Path $fullLink -Target $mapped -ErrorAction Stop | Out-Null
      }
    } catch {
      if (Test-Path -LiteralPath $backup) {
        if ($lk.IsDir) { [IO.Directory]::Move($backup, $fullLink) } else { [IO.File]::Move($backup, $fullLink) }
      }
      $null = $remappedLog.Remove($entry)
      throw
    }
  }
}

function Repair-GitWorktrees([string] $root, [string] $oldBase, [string] $oldReal, [string] $newBase) {
  $gitExe = @($env:PATH -split ';' | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'git.exe' } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }) | Select-Object -First 1
  if (-not $gitExe) { return }
  $reposDir = Join-Path $root 'repos'
  $repoSet = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  if (Test-Path -LiteralPath $reposDir -PathType Container) {
    $rStack = New-Object System.Collections.Generic.Stack[string]
    $rStack.Push($reposDir)
    while ($rStack.Count -gt 0) {
      $d = $rStack.Pop()
      foreach ($child in @(Get-ChildItem -LiteralPath $d -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        $isRepo = (Test-Path -LiteralPath (Join-Path $child.FullName '.git')) -or
          ((Test-Path -LiteralPath (Join-Path $child.FullName 'HEAD') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $child.FullName 'objects') -PathType Container))
        if ($isRepo) {
          $null = $repoSet.Add($child.FullName.TrimEnd('\', '/'))
        } else {
          $rStack.Push($child.FullName)
        }
      }
    }
  }
  $byRepo = New-Object 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string]]' ([StringComparer]::OrdinalIgnoreCase)
  $sessionsDir = Join-Path $root 'sessions'
  if (Test-Path -LiteralPath $sessionsDir -PathType Container) {
    $sStack = New-Object System.Collections.Generic.Stack[string]
    $sStack.Push($sessionsDir)
    while ($sStack.Count -gt 0) {
      $d = $sStack.Pop()
      foreach ($child in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($child.PSIsContainer) {
          $sStack.Push($child.FullName)
        } elseif ($child.Name -eq '.git') {
          $firstLine = Get-Content -LiteralPath $child.FullName -TotalCount 1 -ErrorAction SilentlyContinue
          if ($firstLine -and $firstLine -match '^\s*gitdir:\s*(.+)$') {
            $gd = $Matches[1].Trim().Replace('/', '\')
            if (-not [IO.Path]::IsPathRooted($gd)) {
              $gd = try { [IO.Path]::GetFullPath((Join-Path $child.DirectoryName $gd)) } catch { '' }
            }
            if ($gd -and $gd -match '\\worktrees\\' -and $gd -notmatch '\\modules\\') {
              $mappedGd = Remap-LinkTarget $gd $oldBase $oldReal $newBase
              if ($mappedGd) {
                $wtIdx = $mappedGd.IndexOf('\.git\worktrees\', [StringComparison]::OrdinalIgnoreCase)
                if ($wtIdx -lt 0) { $wtIdx = $mappedGd.IndexOf('\worktrees\', [StringComparison]::OrdinalIgnoreCase) }
                if ($wtIdx -gt 0) {
                  $repoPath = $mappedGd.Substring(0, $wtIdx).TrimEnd('\', '/')
                  if ($repoSet.Contains($repoPath)) {
                    if (-not $byRepo.ContainsKey($repoPath)) {
                      $byRepo[$repoPath] = New-Object System.Collections.Generic.List[string]
                    }
                    $byRepo[$repoPath].Add($child.DirectoryName)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  foreach ($rcDir in $repoSet) {
    try {
      if ($byRepo.ContainsKey($rcDir) -and $byRepo[$rcDir].Count -gt 0) {
        & $gitExe -C $rcDir worktree repair @($byRepo[$rcDir]) 2>$null | Out-Null
      } else {
        & $gitExe -C $rcDir worktree repair 2>$null | Out-Null
      }
      if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine("stillfail move: warning: git worktree repair exited $LASTEXITCODE for $rcDir")
      }
    } catch {}
  }
}

function Test-OneDrivePath([string] $fullPath) {
  $norm = $fullPath.TrimEnd('\', '/')
  foreach ($od in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
    if (-not $od) { continue }
    $odFull = try { [IO.Path]::GetFullPath($od).TrimEnd('\', '/') } catch { '' }
    if ($odFull -and ($norm -ieq $odFull -or $norm.StartsWith($odFull + '\', [StringComparison]::OrdinalIgnoreCase))) {
      return $true
    }
  }
  $cur = $norm
  while ($cur -and $cur.Length -gt 3) {
    if ([StillfailMove.Native]::IsCloudReparsePoint($cur)) {
      return $true
    }
    $parent = Split-Path -Parent $cur
    if (-not $parent -or $parent -eq $cur) { break }
    $cur = $parent.TrimEnd('\', '/')
  }
  return $false
}

# stillfail move <folder>: moves this machine's own station data (%USERPROFILE%\.stillfail or .monoid) to
# <folder>\<product> (another local fixed NTFS/ReFS volume) and leaves %USERPROFILE%\.<product> a directory junction
# pointing there, or brings it back when <folder> is %USERPROFILE%. Aligned with bin/stillfail's exit codes (0, 2..8)
# and stdout progress ("NN%").
function Move-StationData([string] $pick) {
  $ProgressPreference = 'SilentlyContinue'
  $fullOwn = try { [IO.Path]::GetFullPath($own).TrimEnd('\', '/') } catch { '' }
  $fullData = try { [IO.Path]::GetFullPath($data).TrimEnd('\', '/') } catch { '' }
  $fullUser = try { [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/') } catch { '' }
  if ($fullData -ine $fullOwn -and $fullUser) {
    $sfOwn = Join-Path $fullUser '.stillfail'
    $mnOwn = Join-Path $fullUser '.monoid'
    if ($fullData -ieq $sfOwn -or $fullData -ieq $mnOwn) {
      $fullOwn = $fullData
    }
  }
  if (-not $fullOwn -or $fullData -ine $fullOwn) {
    [Console]::Error.WriteLine("stillfail move: only this machine's own station ($fullOwn) moves, not $data"); exit 2
  }
  $product = (Split-Path -Leaf $fullOwn).TrimStart('.')
  if (-not $product) { $product = 'stillfail' }
  $productName = if ($product -eq 'monoid') { 'monoid' } else { 'still.fail' }

  # Self-copy outside the data directory BEFORE loading C# native helpers or acquiring locks,
  # so this script does not lock <data> or compile C# twice.
  if (-not $env:STILLFAIL_MOVE_COPY -and $PSCommandPath) {
    $selfFull = try { [IO.Path]::GetFullPath($PSCommandPath) } catch { '' }
    $curGuess = $null
    $ownProbe = Get-Item -LiteralPath $fullOwn -Force -ErrorAction SilentlyContinue
    if ($ownProbe -and ($ownProbe.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $lt = Get-ReparseTarget $fullOwn
      if ($lt) { $curGuess = try { [IO.Path]::GetFullPath($lt).TrimEnd('\', '/') } catch { $lt.TrimEnd('\', '/') } }
    }
    if ($selfFull -and (
      $selfFull.StartsWith($fullOwn + '\', [StringComparison]::OrdinalIgnoreCase) -or
      ($curGuess -and $selfFull.StartsWith($curGuess + '\', [StringComparison]::OrdinalIgnoreCase))
    )) {
      $copy = Join-Path $env:TEMP "stillfail-move-$PID.ps1"
      Copy-Item -LiteralPath $selfFull -Destination $copy -Force
      Set-Location $env:USERPROFILE
      $psExe = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
      $psi = New-Object System.Diagnostics.ProcessStartInfo $psExe
      $psi.UseShellExecute = $false
      $psi.WorkingDirectory = $env:USERPROFILE
      $psi.Arguments = (@('-InputFormat', 'None', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $copy, 'move', $pick) | ForEach-Object { QuoteArg $_ }) -join ' '
      $prevCopy = $env:STILLFAIL_MOVE_COPY
      $prevData = $env:STILLFAIL_DATA
      $env:STILLFAIL_MOVE_COPY = $copy
      $env:STILLFAIL_DATA = $fullOwn
      try {
        $child = [Diagnostics.Process]::Start($psi)
        $child.WaitForExit()
        $code = $child.ExitCode
      } finally {
        $env:STILLFAIL_MOVE_COPY = $prevCopy
        $env:STILLFAIL_DATA = $prevData
        Remove-Item -LiteralPath $copy -Force -ErrorAction SilentlyContinue
      }
      exit $code
    }
  }

  # Out-of-tree exclusive file lock shared with install-windows.ts (installers hold Write/Write; move holds ReadWrite/None).
  # Acquired BEFORE reading $cur, tasks, space, or occupancy so no concurrent install/update/move can race.
  $lockBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }
  $moveLockDir = Join-Path $lockBase 'stillfail-locks'
  try { New-Item -ItemType Directory -Force $moveLockDir -ErrorAction Stop | Out-Null } catch {
    [Console]::Error.WriteLine("stillfail move: cannot create lock directory $moveLockDir ($($_.Exception.Message))"); exit 5
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  $hashBytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($fullOwn.ToLowerInvariant()))
  $sha.Dispose()
  $moveLockFile = Join-Path $moveLockDir ('data-' + ([BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant().Substring(0, 32)) + '.lock')
  $moveLock = $null
  try {
    $moveLock = New-Object IO.FileStream($moveLockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  } catch {
    [Console]::Error.WriteLine('stillfail move: another move, install, or update is already running for this station'); exit 5
  }

  try {
    # Where the data currently lives: %USERPROFILE%\.<product> or the target of its junction.
    $ownItem = Get-Item -LiteralPath $fullOwn -Force -ErrorAction SilentlyContinue
    if (-not $ownItem) {
      [Console]::Error.WriteLine("stillfail move: no data in $fullOwn"); exit 8
    }
    if ($ownItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      $linkTarget = Get-ReparseTarget $fullOwn
      if (-not $linkTarget -or -not (Test-Path -LiteralPath $linkTarget -PathType Container)) {
        [Console]::Error.WriteLine("stillfail move: its data is not there ($linkTarget): the disk it is on is not connected"); exit 8
      }
      $verifiedTarget = Assert-SafeStationTarget $fullOwn 'move'
      $cur = if ($verifiedTarget) { $verifiedTarget } else { try { [IO.Path]::GetFullPath($linkTarget).TrimEnd('\', '/') } catch { $linkTarget.TrimEnd('\', '/') } }
    } else {
      if (-not $ownItem.PSIsContainer) {
        [Console]::Error.WriteLine("stillfail move: no data in $fullOwn"); exit 8
      }
      $cur = $fullOwn
    }

    # Validate target folder: must be an existing absolute local drive path (no relative, drive-relative D:foo, UNC, device).
    if (-not $pick -or $pick -notmatch '^[A-Za-z]:[\\/]' -or $pick.StartsWith('\\')) {
      [Console]::Error.WriteLine('stillfail move: give the folder as a whole local drive path'); exit 2
    }
    if (-not (Test-Path -LiteralPath $pick -PathType Container)) {
      [Console]::Error.WriteLine("stillfail move: no folder $pick"); exit 2
    }
    $pickFull = try { [IO.Path]::GetFullPath($pick) } catch { '' }
    if (-not $pickFull -or $pickFull -notmatch '^[A-Za-z]:\\') {
      [Console]::Error.WriteLine('stillfail move: give the folder as a whole local drive path'); exit 2
    }

    Ensure-MoveNative
    $curReal = [StillfailMove.Native]::GetFinalPath($cur)
    if (-not $curReal) { $curReal = $cur }
    $curReal = $curReal.TrimEnd('\', '/')
    $pickReal = [StillfailMove.Native]::GetFinalPath($pickFull)
    if (-not $pickReal -or $pickReal -notmatch '^[A-Za-z]:\\') {
      [Console]::Error.WriteLine("stillfail move: cannot resolve physical path for $pickFull"); exit 2
    }
    $pickNorm = if ($pickReal.Length -gt 3) { $pickReal.TrimEnd('\', '/') } else { $pickReal }
    $userReal = [StillfailMove.Native]::GetFinalPath($fullUser)
    if (-not $userReal) { $userReal = $fullUser }
    $userReal = $userReal.TrimEnd('\', '/')

    $to = if ($pickNorm -ieq $userReal -or $pickNorm -ieq $fullUser) { $fullOwn } else { Join-Path $pickNorm $product }
    $to = [IO.Path]::GetFullPath($to).TrimEnd('\', '/')
    if ($to -ieq $cur -or $to -ieq $curReal) {
      [Console]::Out.WriteLine("stillfail move: already in $to"); exit 0
    }
    if ($to -ine $fullOwn -and (Test-ForbiddenStationRoot $to)) {
      [Console]::Error.WriteLine("stillfail move: refusing to move station data into protected location $to"); exit 2
    }
    if ($to -ine $fullOwn -and -not (Test-StationEvidence $cur)) {
      [Console]::Error.WriteLine("stillfail move: refusing to move $cur (not a verified $product station directory)"); exit 2
    }
    if (($to + '\').StartsWith($cur + '\', [StringComparison]::OrdinalIgnoreCase) -or
        ($to + '\').StartsWith($curReal + '\', [StringComparison]::OrdinalIgnoreCase) -or
        ($to -ine $fullOwn -and ($to + '\').StartsWith($fullOwn + '\', [StringComparison]::OrdinalIgnoreCase))) {
      [Console]::Error.WriteLine("stillfail move: $to is inside its data"); exit 2
    }

    [uint32]$driveType = 0
    [string]$fsName = ''
    [long]$freeBytes = 0
    if (-not [StillfailMove.Native]::GetVolumeInfo($pickReal, [ref]$driveType, [ref]$fsName, [ref]$freeBytes)) {
      [Console]::Error.WriteLine("stillfail move: cannot inspect target volume for $pickReal"); exit 2
    }
    if ($driveType -ne 3 -or ($fsName -ine 'NTFS' -and $fsName -ine 'ReFS')) {
      [Console]::Error.WriteLine("stillfail move: target must be on a local fixed NTFS or ReFS volume (got type=$driveType, fs=$fsName)"); exit 2
    }
    if ((Test-OneDrivePath $pickFull) -or (Test-OneDrivePath $pickReal)) {
      [Console]::Error.WriteLine("stillfail move: cannot move station data into a OneDrive or cloud-synced folder ($pickReal)"); exit 2
    }

    # Read-only target occupancy check (defer removing an empty directory until all validations pass).
    $removeEmptyTo = $false
    if ($to -ine $fullOwn) {
      $existing = Get-Item -LiteralPath $to -Force -ErrorAction SilentlyContinue
      if ($existing) {
        if ($existing.PSIsContainer -and -not ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -and @(Get-ChildItem -LiteralPath $to -Force -ErrorAction SilentlyContinue).Count -eq 0) {
          $removeEmptyTo = $true
        } else {
          [Console]::Error.WriteLine("stillfail move: $to is there already"); exit 3
        }
      }
    }

    # Check scheduled tasks ownership (with path boundary matching) & read-only admin elevation pre-check.
    $kept = $null
    try { $kept = Get-Content -Raw -Encoding UTF8 (Join-Path $cur 'windows.json') | ConvertFrom-Json } catch {}
    $task = if ($kept.task) { [string]$kept.task } else { "$productName station" }
    $before = "$productName station"
    $olds = @(if ($before -ne $task) { $before, "$before rescue" })
    $schedSvc = $null
    $rootFolder = $null
    try {
      $schedSvc = New-Object -ComObject Schedule.Service
      $schedSvc.Connect()
      $rootFolder = $schedSvc.GetFolder('\')
    } catch {
      [Console]::Error.WriteLine("stillfail move: cannot query Windows Task Scheduler ($($_.Exception.Message))"); exit 5
    }
    $tasks = @(foreach ($name in @($task, "$task update", "$task elevation", "$task rescue") + $olds) {
      $t = $null
      try {
        $t = $rootFolder.GetTask($name)
      } catch {
        $notFound = $false
        $ex = $_.Exception
        while ($ex) {
          if ($ex.HResult -in (-2147024894, -2147024893)) { $notFound = $true; break }
          $ex = $ex.InnerException
        }
        if ($notFound) { continue }
        [Console]::Error.WriteLine("stillfail move: cannot query scheduled task '$name' ($($_.Exception.Message))"); exit 5
      }
      if (-not $t) { continue }
      $acts = @()
      try {
        foreach ($act in $t.Definition.Actions) { $acts += $act }
      } catch {
        [Console]::Error.WriteLine("stillfail move: cannot read actions for scheduled task '$name' ($($_.Exception.Message))"); exit 5
      }
      if ($acts.Count -eq 0) {
        [Console]::Error.WriteLine("stillfail move: scheduled task '$name' has no readable actions; refusing to modify unverified task"); exit 5
      }
      $matches = @($acts | Where-Object {
        $s = ([string]$_.Path + ' ' + [string]$_.Arguments + ' ' + [string]$_.WorkingDirectory)
        (Test-PathInText $s $fullOwn) -or (Test-PathInText $s $cur) -or (Test-PathInText $s $curReal)
      })
      if ($matches.Count -eq 0) { continue }
      $t
    })
    if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      foreach ($t in $tasks) {
        $needsAdmin = $false
        try { $needsAdmin = ($t.Definition.Principal.RunLevel -eq 1) } catch { $needsAdmin = $true }
        if (-not $needsAdmin) {
          try { $null = $t.Xml } catch { $needsAdmin = $true }
        }
        if ($needsAdmin) {
          [Console]::Error.WriteLine("stillfail move: nothing was changed. This station was installed as administrator: open PowerShell as administrator, then run $product move"); exit 5
        }
      }
    }

    # Check whether an installer/updater holds install.lock\pid.
    $lockPidFile = Join-Path $cur 'run\install.lock\pid'
    if (Test-Path -LiteralPath $lockPidFile -PathType Leaf) {
      $lockPidText = (Get-Content -LiteralPath $lockPidFile -Raw -ErrorAction SilentlyContinue)
      if ($lockPidText -and $lockPidText.Trim() -match '^\d+$') {
        $lockPid = [int]$lockPidText.Trim()
        if ($lockPid -ne $PID -and (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)) {
          [Console]::Error.WriteLine("stillfail move: an install or update is currently running (pid $lockPid)"); exit 5
        }
      }
    }

    # Same volume vs cross-volume check and disk space pre-check (still read-only).
    $curVol = [StillfailMove.Native]::GetVolumeId($curReal)
    $pickVol = [StillfailMove.Native]::GetVolumeId($pickReal)
    $same = ($curVol -and $pickVol -and ($curVol -ieq $pickVol) -and -not $env:STILLFAIL_MOVE_APART)
    [long]$need = 0
    if (-not $same) {
      $need = Get-DirBytes $cur
      [long]$reserve = $need + [Math]::Min([long]([Math]::Floor($need / 10)), 536870912L) + 104857600L
      if ($env:STILLFAIL_MOVE_FREE_BYTES -match '^\d+$') { $freeBytes = [long]$env:STILLFAIL_MOVE_FREE_BYTES }
      if ($freeBytes -lt $reserve) {
        [Console]::Error.WriteLine("stillfail move: $pickReal has $freeBytes bytes free, needs $reserve bytes for $need bytes of data"); exit 4
      }
    }

    $mainTask = $tasks | Where-Object { $_.Name -eq $task } | Select-Object -First 1
    $mainTaskEnabled = ($null -ne $mainTask -and [bool]$mainTask.Enabled)

    $stationProcExes = @('node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe', 'stillfail-reader.exe', 'stillfail-pion.exe', 'stillfail-station-pion.exe', 'stillfail-cli.exe', 'stillfail-rescue.exe')
    $findStationProcs = {
      param([string]$activeDir)
      $candPids = @([Diagnostics.Process]::GetProcesses() | Where-Object { ($_.ProcessName + '.exe') -in $stationProcExes } | ForEach-Object { [int]$_.Id })
      if ($candPids.Count -eq 0) { return @() }
      $app1 = Join-Path $fullOwn 'app'
      $app2 = Join-Path $activeDir 'app'
      $said = $null
      try { $said = Get-Content (Join-Path $activeDir 'run\station.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch {}
      @(Query-Win32Processes $candPids | Where-Object {
        $_.CommandLine -and (
          (Test-PathInText $_.CommandLine $app1) -or (Test-PathInText $_.CommandLine $app2) -or
          ($_.Name -eq 'stillfail-rescue.exe' -and ((Test-PathInText $_.CommandLine $fullOwn) -or (Test-PathInText $_.CommandLine $activeDir))) -or
          ($said.pid -and $_.ProcessId -eq [int]$said.pid -and ((Test-PathInText $_.CommandLine $fullOwn) -or (Test-PathInText $_.CommandLine $activeDir)))
        ) -and $_.Name -in $stationProcExes
      })
    }

    $wasRunning = $false
    try {
      $wasRunning = ((& $findStationProcs $cur).Count -gt 0)
    } catch {
      [Console]::Error.WriteLine("stillfail move: cannot inspect running processes ($($_.Exception.Message))"); exit 5
    }
    if ($wasRunning -and (-not $mainTask -or -not $mainTaskEnabled) -and -not $env:STILLFAIL_MOVE_START_CMD) {
      [Console]::Error.WriteLine('stillfail move: station is running without an enabled scheduled task; stop it first before moving'); exit 5
    }
    $shouldStart = ([bool]$env:STILLFAIL_MOVE_START_CMD) -or $mainTaskEnabled

    # Exclusive unique stage directory: verify writability and lock down private NTFS ACL before copying anything.
    $nonce = "$PID-" + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $stage = "$to.moving-$nonce"
    $stageCreated = [StillfailMove.Native]::CreateDirectoryExclusive($stage)
    if (-not $stageCreated) {
      [Console]::Error.WriteLine("stillfail move: cannot create exclusive stage directory $stage"); exit 5
    }
    try {
      Set-PrivateAcl $stage
      $probeFile = Join-Path $stage '.stillfail-write-probe'
      [IO.File]::WriteAllText($probeFile, 'ok')
      [IO.File]::Delete($probeFile)
    } catch {
      try { Remove-TreeNoFollow $stage } catch {}
      $stageCreated = $false
      [Console]::Error.WriteLine("stillfail move: cannot write in $pickReal ($($_.Exception.Message))"); exit 5
    }

    $stopAll = {
      param([string]$activeDir)
      foreach ($t in $tasks) { try { $t.Stop(0) } catch {} }
      $leftMain = @(& $findStationProcs $activeDir)
      if ($leftMain.Count -gt 0) {
        $leftMain | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        $deadline = (Get-Date).AddSeconds(5)
        while ((& $findStationProcs $activeDir).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
        $leftMain = @(& $findStationProcs $activeDir)
      }

      $app1 = Join-Path $fullOwn 'app'
      $app2 = Join-Path $activeDir 'app'
      $runDirs = @(@([IO.Path]::GetFullPath((Join-Path $fullOwn 'run') + '/'), [IO.Path]::GetFullPath((Join-Path $activeDir 'run') + '/')) | Select-Object -Unique)
      $apps = @(@(($app1 + '\'), ($app1 + '.old'), ($app2 + '\'), ($app2 + '.old')) | Select-Object -Unique)
      $told = @(Get-ChildItem ([IO.Path]::GetFullPath((Join-Path $activeDir 'run') + '/') + '*/*.json') -ErrorAction SilentlyContinue | ForEach-Object { try { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } catch {} } | Where-Object { $_.runner -and $_.pid -and $_.startedAt })
      $findRunners = {
        $runnerPids = @([Diagnostics.Process]::GetProcesses() | Where-Object { $_.ProcessName -like 'stillfail-runner*' } | ForEach-Object { [int]$_.Id })
        if ($runnerPids.Count -eq 0 -and $told.Count -eq 0) { return @() }
        $needPids = @(@($runnerPids + ($told | ForEach-Object { [int]$_.pid }) + ($told | ForEach-Object { [int]$_.runner })) | Where-Object { $_ -gt 0 } | Select-Object -Unique)
        if ($needPids.Count -eq 0) { return @() }
        $all = @(Query-Win32Processes $needPids)
        foreach ($p in $all) {
          if ($p.Name -notlike 'stillfail-runner*.exe') { continue }
          $m = [regex]::Match([string]$p.CommandLine, '^(?:"[^"]*"|[^"])*?\s--(?:\s|dir(?:\s+|=)(?:"([^"]+)"|(\S+)))')
          $dir = $m.Groups[1].Value + $m.Groups[2].Value
          if ($dir) {
            $val = try { [IO.Path]::GetFullPath($dir) } catch { '' }
            if ($runDirs | Where-Object { $val.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) { $p }
          } elseif ($p.ExecutablePath -and (($runDirs + $apps) | Where-Object { $p.ExecutablePath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { $p }
        }
        foreach ($r in $told) {
          $at = ([datetime]'1970-01-01').AddMilliseconds($r.startedAt)
          $agent = $all | Where-Object { $_.ProcessId -eq $r.pid -and $_.ParentProcessId -eq $r.runner -and $_.CreationDate -and [Math]::Abs(($_.CreationDate.ToUniversalTime() - $at).TotalSeconds - 29) -le 30 }
          if ($agent -and -not ($all | Where-Object { $_.ProcessId -eq $r.runner -and $_.Name -notlike 'stillfail-runner*.exe' -and $_.CreationDate -le $agent.CreationDate })) { $agent }
        }
      }
      $leftRunners = @(& $findRunners)
      if ($leftRunners.Count -gt 0) {
        $rDeadline = (Get-Date).AddSeconds(5)
        do {
          $leftRunners | ForEach-Object { & cmd.exe /c "taskkill.exe /PID $($_.ProcessId) /T /F >nul 2>&1" }
          Start-Sleep -Milliseconds 250
          $leftRunners = @(& $findRunners)
        } while ($leftRunners.Count -gt 0 -and (Get-Date) -lt $rDeadline)
      }
      return @($leftMain + $leftRunners)
    }

    $startAll = {
      if (-not $shouldStart) { return $true }
      if ($env:STILLFAIL_MOVE_START_CMD) {
        & cmd.exe /c $env:STILLFAIL_MOVE_START_CMD | Out-Null
        return ($LASTEXITCODE -eq 0)
      }
      if (-not $mainTask) { return $true }
      try { $null = $mainTask.Run($null); return $true } catch { return $false }
    }

    $waitReady = {
      param([long]$sinceMs)
      if (-not $shouldStart) { return $true }
      if (-not $env:STILLFAIL_MOVE_START_CMD -and -not $mainTask) { return $true }
      $waitSec = if ($env:STILLFAIL_MOVE_WAIT -match '^\d+$') { [int]$env:STILLFAIL_MOVE_WAIT } else { 180 }
      $healthPath = Join-Path $fullOwn 'run\health.json'
      $stationPath = Join-Path $fullOwn 'run\station.json'
      for ($i = 0; $i -lt $waitSec; $i++) {
        try {
          if (Test-Path -LiteralPath $healthPath) {
            $h = Get-Content -LiteralPath $healthPath -Raw -ErrorAction Stop | ConvertFrom-Json
            if ($h.updatedAt -and [long]$h.updatedAt -gt $sinceMs) { return $true }
          }
        } catch {}
        try {
          if (Test-Path -LiteralPath $stationPath) {
            $s = Get-Content -LiteralPath $stationPath -Raw -ErrorAction Stop | ConvertFrom-Json
            if ($s.startedAt -and [long]$s.startedAt -gt 0 -and [long]$s.startedAt -gt $sinceMs -and $s.pid -and (Get-Process -Id ([int]$s.pid) -ErrorAction SilentlyContinue)) {
              return $true
            }
          }
        } catch {}
        Start-Sleep -Seconds 1
      }
      return $false
    }

    Set-Location $env:USERPROFILE
    $old = $null
    $oldJunctionRemoved = $false
    $origMovedAway = $false
    $curMovedTo = $null
    $stageMovedTo = $null
    $newJunctionCreated = $false
    $remappedLog = New-Object System.Collections.Generic.List[object]
    $internalLinks = New-Object System.Collections.Generic.List[object]
    $repairedGit = $false
    $stopAttempted = $false
    $switched = $false
    $committed = $false
    $failCode = 6
    $failMsg = ''

    try {
      [Console]::Out.WriteLine('stillfail move: stopping the station')
      $stopAttempted = $true
      $stillRunning = @(& $stopAll $cur)
      if ($stillRunning.Count -gt 0) {
        $pids = ($stillRunning | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
        throw "some processes did not exit in time: $pids"
      }

      if (-not $same) {
        [Console]::Out.WriteLine("stillfail move: copying $cur to $to")
        if ($env:STILLFAIL_MOVE_FAIL_COPY) { throw "copy failed (simulated)" }
        $srcInv = Get-TreeInventory $cur
        $robo = Join-Path $env:SystemRoot 'System32\robocopy.exe'
        $psi = New-Object System.Diagnostics.ProcessStartInfo $robo
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $psi.Arguments = (QuoteArg $cur) + ' ' + (QuoteArg $stage) + ' /E /COPY:DAT /R:2 /W:1 /XJ /NFL /NDL /NJH /NJS /NP'
        $proc = [Diagnostics.Process]::Start($psi)
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        while (-not $proc.HasExited) {
          if ($need -gt 0) {
            $has = Get-DirBytes $stage
            $pct = [int][Math]::Floor($has * 100.0 / $need)
            if ($pct -gt 99) { $pct = 99 }
            if ($pct -lt 0) { $pct = 0 }
            [Console]::Out.WriteLine("$pct%")
          }
          Start-Sleep -Seconds 1
        }
        $proc.WaitForExit()
        $rc = $proc.ExitCode
        $null = $outTask.Result
        $errText = $errTask.Result
        if ($rc -ge 8) {
          if ($errText) { [Console]::Error.WriteLine($errText.Trim()) }
          throw "robocopy exited with code $rc"
        }

        # Split links into external (created & verified in $stage) vs internal (pointing into $to, created AFTER moving $stage -> $to
        # because PowerShell 5.1 New-Item -ItemType Junction validates that the target path exists).
        $expectedExternalLinks = New-Object 'System.Collections.Generic.Dictionary[string, object]' ([StringComparer]::OrdinalIgnoreCase)
        foreach ($lk in $srcInv.Links) {
          if (-not $lk.Target) { throw "unresolvable internal link: $($lk.Rel)" }
          $newTarget = Remap-LinkTarget $lk.Target $cur $curReal $to
          if ($newTarget -ine $lk.Target) {
            $internalLinks.Add([pscustomobject]@{ Rel = $lk.Rel; Target = $newTarget; IsDir = $lk.IsDir; IsJunction = $lk.IsJunction })
            continue
          }
          $dstLink = Join-Path $stage $lk.Rel
          $dstParent = Split-Path -Parent $dstLink
          if ($dstParent -and -not (Test-Path -LiteralPath $dstParent)) {
            [IO.Directory]::CreateDirectory($dstParent) | Out-Null
          }
          if ($lk.IsJunction) {
            New-Item -ItemType Junction -Path $dstLink -Target $newTarget -ErrorAction Stop | Out-Null
          } else {
            New-Item -ItemType SymbolicLink -Path $dstLink -Target $newTarget -ErrorAction Stop | Out-Null
          }
          $expectedExternalLinks[$lk.Rel] = [pscustomobject]@{ Target = $newTarget; IsDir = $lk.IsDir; IsJunction = $lk.IsJunction }
        }

        # Verify key directories, every regular file (relative path + byte length), and every external link.
        foreach ($checkDir in @('app', 'mesh')) {
          if ((Test-Path -LiteralPath (Join-Path $cur $checkDir)) -and -not (Test-Path -LiteralPath (Join-Path $stage $checkDir))) {
            throw "missing key directory after copy: $checkDir"
          }
        }
        $dstInv = Get-TreeInventory $stage
        if ($dstInv.Files.Count -ne $srcInv.Files.Count) {
          throw "copied file count mismatch (got $($dstInv.Files.Count), expected $($srcInv.Files.Count))"
        }
        foreach ($kv in $srcInv.Files.GetEnumerator()) {
          if (-not $dstInv.Files.ContainsKey($kv.Key) -or $dstInv.Files[$kv.Key] -ne $kv.Value) {
            throw "copied file verification mismatch: $($kv.Key)"
          }
        }
        if ($dstInv.Links.Count -ne $expectedExternalLinks.Count) {
          throw "copied external link count mismatch (got $($dstInv.Links.Count), expected $($expectedExternalLinks.Count))"
        }
        foreach ($dlk in $dstInv.Links) {
          if (-not $expectedExternalLinks.ContainsKey($dlk.Rel)) { throw "unexpected link in stage: $($dlk.Rel)" }
          $exp = $expectedExternalLinks[$dlk.Rel]
          if ($dlk.IsDir -ne $exp.IsDir -or $dlk.IsJunction -ne $exp.IsJunction -or -not (Test-SameLinkTarget $dlk.Target $exp.Target)) {
            throw "recreated external link mismatch for $($dlk.Rel)"
          }
        }
        [Console]::Out.WriteLine('100%')
      } else {
        Remove-TreeNoFollow $stage
        $stageCreated = $false
      }

      $since = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($removeEmptyTo -and (Test-Path -LiteralPath $to -PathType Container)) {
        [IO.Directory]::Delete($to, $false)
      }
      if ($same) {
        if ($to -ieq $fullOwn) {
          Remove-ReparseNode $fullOwn
          $oldJunctionRemoved = $true
          [IO.Directory]::Move($cur, $fullOwn)
          $curMovedTo = $fullOwn
          $origMovedAway = $true
          Remap-InternalLinks $fullOwn $cur $curReal $fullOwn $nonce $remappedLog
          Set-PrivateAclTree $fullOwn
        } else {
          if ($cur -ieq $fullOwn) {
            [IO.Directory]::Move($fullOwn, $to)
            $curMovedTo = $to
            $origMovedAway = $true
          } else {
            Remove-ReparseNode $fullOwn
            $oldJunctionRemoved = $true
            [IO.Directory]::Move($cur, $to)
            $curMovedTo = $to
            $origMovedAway = $true
          }
          Remap-InternalLinks $to $cur $curReal $to $nonce $remappedLog
          Set-PrivateAclTree $to
          New-Item -ItemType Junction -Path $fullOwn -Target $to -ErrorAction Stop | Out-Null
          $newJunctionCreated = $true
        }
      } else {
        $old = $cur
        if ($cur -ieq $fullOwn) {
          $old = "$fullOwn.moved-$nonce"
          [IO.Directory]::Move($fullOwn, $old)
          $curMovedTo = $old
          $origMovedAway = $true
        } else {
          Remove-ReparseNode $fullOwn
          $oldJunctionRemoved = $true
        }
        [IO.Directory]::Move($stage, $to)
        $stageMovedTo = $to
        # Create and verify internal links now that $to exists on disk, before publishing $fullOwn junction.
        foreach ($ilk in $internalLinks) {
          $dstLink = Join-Path $to $ilk.Rel
          $dstParent = Split-Path -Parent $dstLink
          if ($dstParent -and -not (Test-Path -LiteralPath $dstParent)) {
            [IO.Directory]::CreateDirectory($dstParent) | Out-Null
          }
          if ($ilk.IsJunction) {
            New-Item -ItemType Junction -Path $dstLink -Target $ilk.Target -ErrorAction Stop | Out-Null
          } else {
            New-Item -ItemType SymbolicLink -Path $dstLink -Target $ilk.Target -ErrorAction Stop | Out-Null
          }
          $actualTarget = Get-ReparseTarget $dstLink
          if (-not $actualTarget -or -not (Test-SameLinkTarget $actualTarget $ilk.Target)) {
            throw "recreated internal link mismatch for $($ilk.Rel) (got '$actualTarget', expected '$($ilk.Target)')"
          }
        }
        if ($to -ine $fullOwn) {
          New-Item -ItemType Junction -Path $fullOwn -Target $to -ErrorAction Stop | Out-Null
          $newJunctionCreated = $true
        }
      }
      $switched = $true

      # Clear stale disk-low marker from the previous volume.
      $diskLow = Join-Path $to 'run\disk-low.json'
      if (Test-Path -LiteralPath $diskLow) {
        Remove-Item -LiteralPath $diskLow -Force -ErrorAction SilentlyContinue
      }

      # Best-effort per-repo git worktree repair grouped strictly by each worktree's gitdir target.
      Repair-GitWorktrees $to $cur $curReal $to
      $repairedGit = $true

      # Commit point: starting and verifying readiness at the new location.
      [Console]::Out.WriteLine("stillfail move: starting the station from $to")
      if ((& $startAll) -and (& $waitReady $since)) {
        $committed = $true
      } else {
        $failCode = 7
        $failMsg = "the station did not start from $to"
        throw $failMsg
      }
    } catch {
      if (-not $failMsg) { $failMsg = $_.Exception.Message }
      [Console]::Error.WriteLine("stillfail move: $failMsg; rolling back to $cur")
      $rollbackOk = $true
      $newStopped = $true
      $origRestored = (-not $origMovedAway)
      $quarantine = $null
      if ($switched) {
        try {
          $leftNew = @(& $stopAll $to)
          if ($leftNew.Count -gt 0) {
            $pids = ($leftNew | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
            [Console]::Error.WriteLine("stillfail move: rollback blocked because processes are still running in ${to}: $pids")
            $rollbackOk = $false
            $newStopped = $false
          }
        } catch {
          [Console]::Error.WriteLine("stillfail move: rollback blocked because process check failed for ${to}: $($_.Exception.Message)")
          $rollbackOk = $false
          $newStopped = $false
        }
      }
      if ($rollbackOk) {
        # 1) Remove newly published junction first so $fullOwn is freed.
        if ($newJunctionCreated) {
          try {
            $ownNow = Get-Item -LiteralPath $fullOwn -Force -ErrorAction SilentlyContinue
            if ($ownNow -and ($ownNow.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Remove-ReparseNode $fullOwn }
          } catch {
            $rollbackOk = $false
            [Console]::Error.WriteLine("stillfail move: rollback error removing junction ${fullOwn}: $($_.Exception.Message)")
          }
        }
        # 2) Quarantine the moved copy in its own try/catch so a locked new copy never blocks restoring the original tree.
        if ($stageMovedTo -and (Test-Path -LiteralPath $stageMovedTo)) {
          try {
            $q = "$stageMovedTo.rollback-$nonce"
            [IO.Directory]::Move($stageMovedTo, $q)
            $quarantine = $q
          } catch {
            $rollbackOk = $false
            [Console]::Error.WriteLine("stillfail move: warning: could not quarantine moved copy at ${stageMovedTo}: $($_.Exception.Message)")
          }
        }
        if ($env:STILLFAIL_MOVE_OCCUPY_ON_ROLLBACK -eq '1' -and -not (Test-Path -LiteralPath $cur)) {
          [IO.Directory]::CreateDirectory($cur) | Out-Null; [IO.File]::WriteAllText((Join-Path $cur 'intruder.txt'), 'occupied')
        }
        # 3) Independently restore the original tree & junction unless $stageMovedTo still occupies $fullOwn or $cur was occupied.
        $blockedByStageAtOwn = ($stageMovedTo -ieq $fullOwn) -and (Test-Path -LiteralPath $fullOwn)
        if ($blockedByStageAtOwn) {
          $rollbackOk = $false
          [Console]::Error.WriteLine("stillfail move: cannot restore original data while moved copy still occupies $fullOwn")
        } elseif ($origMovedAway -and ($curMovedTo -ine $cur) -and (Test-Path -LiteralPath $cur)) {
          $rollbackOk = $false
          $origRestored = $false
          [Console]::Error.WriteLine("stillfail move: cannot restore original data because $cur is now occupied; original data preserved at $curMovedTo")
        } else {
          try {
            if ($origMovedAway -and $curMovedTo -and ($curMovedTo -ine $cur) -and (Test-Path -LiteralPath $curMovedTo)) {
              [IO.Directory]::Move($curMovedTo, $cur)
              $origRestored = $true
            }
            if ($origRestored) {
              if ($remappedLog.Count -gt 0) {
                for ($ri = $remappedLog.Count - 1; $ri -ge 0; $ri--) {
                  $rl = $remappedLog[$ri]
                  $lp = Join-Path $cur $rl.Rel
                  $bp = if ($rl.BackupRel) { Join-Path $cur $rl.BackupRel } else { $null }
                  if ($bp -and (Test-Path -LiteralPath $bp)) {
                    if (Test-Path -LiteralPath $lp) { Remove-ReparseNode $lp }
                    if ($rl.IsDir) { [IO.Directory]::Move($bp, $lp) } else { [IO.File]::Move($bp, $lp) }
                  } else {
                    if (Test-Path -LiteralPath $lp) { Remove-ReparseNode $lp }
                    if ($rl.IsJunction) {
                      New-Item -ItemType Junction -Path $lp -Target $rl.OldTarget -ErrorAction Stop | Out-Null
                    } else {
                      New-Item -ItemType SymbolicLink -Path $lp -Target $rl.OldTarget -ErrorAction Stop | Out-Null
                    }
                  }
                }
              }
              if ($oldJunctionRemoved -and -not (Test-Path -LiteralPath $fullOwn)) {
                New-Item -ItemType Junction -Path $fullOwn -Target $cur -ErrorAction Stop | Out-Null
              }
              if ($same -and $repairedGit) {
                Repair-GitWorktrees $cur $to $to $cur
              }
            }
          } catch {
            $rollbackOk = $false
            [Console]::Error.WriteLine("stillfail move: rollback error: $($_.Exception.Message)")
          }
        }
      }
      $entryRestored = $false
      $ownAfter = Get-Item -LiteralPath $fullOwn -Force -ErrorAction SilentlyContinue
      if ($cur -ieq $fullOwn) {
        $entryRestored = ($null -ne $ownAfter -and $ownAfter.PSIsContainer -and -not ($ownAfter.Attributes -band [IO.FileAttributes]::ReparsePoint))
      } elseif ($ownAfter -and ($ownAfter.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $restoredTgt = Get-ReparseTarget $fullOwn
        $entryRestored = ($null -ne $restoredTgt -and $restoredTgt.TrimEnd('\', '/') -ieq $cur.TrimEnd('\', '/') -and (Test-Path -LiteralPath $cur -PathType Container))
      }
      if ($newStopped -and $origRestored -and $entryRestored -and $stopAttempted) {
        $rollbackSince = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $restarted = (& $startAll) -and (& $waitReady $rollbackSince)
        if ($shouldStart -and -not $restarted) {
          $rollbackOk = $false
          [Console]::Error.WriteLine("stillfail move: rollback could not restart the station at $cur")
        }
      }
      if ($rollbackOk -and $origRestored -and $entryRestored) {
        if ($quarantine -and (Test-Path -LiteralPath $quarantine)) {
          try { Remove-TreeNoFollow $quarantine } catch {}
        }
        if ($stageCreated -and -not $stageMovedTo -and (Test-Path -LiteralPath $stage)) {
          try { Remove-TreeNoFollow $stage } catch {}
        }
        [Console]::Error.WriteLine("stillfail move: $failMsg, so its data stays in $cur")
      } else {
        $preserved = @()
        if ($curMovedTo -and ($curMovedTo -ine $cur) -and (Test-Path -LiteralPath $curMovedTo)) { $preserved += $curMovedTo }
        if ($stageMovedTo -and (Test-Path -LiteralPath $stageMovedTo)) { $preserved += $stageMovedTo }
        if ($quarantine -and (Test-Path -LiteralPath $quarantine)) { $preserved += $quarantine }
        if ($preserved.Count -gt 0) {
          [Console]::Error.WriteLine("stillfail move: rollback incomplete; preserved copies: $($preserved -join ', ')")
        }
        if ($stageCreated -and -not $stageMovedTo -and (Test-Path -LiteralPath $stage)) {
          try { Remove-TreeNoFollow $stage } catch {}
        }
        $actualEntry = if ($ownAfter -and ($ownAfter.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          "$fullOwn -> $(Get-ReparseTarget $fullOwn)"
        } elseif ($ownAfter) {
          $fullOwn
        } else {
          "(missing: $fullOwn)"
        }
        [Console]::Error.WriteLine("stillfail move: $failMsg; rollback incomplete (entry=$actualEntry, original=$cur)")
      }
      exit $failCode
    }

    # Post-commit cleanup of old copy & same-volume remap backups: OUTSIDE try/catch so a locked/unremovable file never triggers rollback.
    if ($committed) {
      if ($remappedLog.Count -gt 0) {
        foreach ($rl in $remappedLog) {
          if (-not $rl.BackupRel) { continue }
          $bp = Join-Path $to $rl.BackupRel
          if (Test-Path -LiteralPath $bp) {
            try { Remove-ReparseNode $bp } catch {
              [Console]::Error.WriteLine("stillfail move: warning: could not remove remap backup $bp ($($_.Exception.Message))")
            }
          }
        }
      }
      if ($old) {
        [Console]::Out.WriteLine('stillfail move: removing the old copy')
        try {
          Remove-TreeNoFollow $old
        } catch {
          [Console]::Error.WriteLine("stillfail move: warning: moved to $to, but could not remove old copy at $old ($($_.Exception.Message)); you may delete it manually")
        }
      }
      [Console]::Out.WriteLine('100%')
      [Console]::Out.WriteLine("stillfail move: moved to $to")
      exit 0
    }
  } finally {
    if ($moveLock) { try { $moveLock.Dispose() } catch {} }
  }
}

switch ("$($a[0]) $($a[1])".Trim()) {
  { $a[0] -eq 'uninstall' } {
    if ($a.Count -eq 1) { Uninstall $false }
    if ($a.Count -eq 2 -and $a[1] -eq '--purge') {
      Assert-SafeStationTarget $data 'uninstall' | Out-Null
      Uninstall $true
    }
    [Console]::Error.WriteLine('usage: stillfail uninstall [--purge]'); exit 2
  }
  { $a[0] -eq 'move' } {
    if ($a.Count -ne 2 -or -not $a[1]) { [Console]::Error.WriteLine('usage: stillfail move <folder>'); exit 2 }
    Move-StationData $a[1]
  }
  default { RunCli }
}
