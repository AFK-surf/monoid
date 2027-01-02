param(
  [string]$ManifestUrl = 'https://app.still.fail/releases/station.json'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (Test-Path 'Variable:PSNativeCommandUseErrorActionPreference') {
  $PSNativeCommandUseErrorActionPreference = $false
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

$utf8NoBom = [Text.UTF8Encoding]::new($false)
$baseTemp = [Environment]::GetEnvironmentVariable('RUNNER_TEMP')
if ([string]::IsNullOrWhiteSpace($baseTemp)) {
  $baseTemp = [IO.Path]::GetTempPath()
}
$work = Join-Path $baseTemp ('sf-win-signed-drill-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
$workPrefix = [IO.Path]::GetFullPath($work).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar

$origStillfailData = [Environment]::GetEnvironmentVariable('STILLFAIL_DATA')
$origUpdaterHanded = [Environment]::GetEnvironmentVariable('STILLFAIL_UPDATER_HANDED')
$origInstallerHanded = [Environment]::GetEnvironmentVariable('STILLFAIL_INSTALLER_HANDED')

$trackedPids = New-Object 'System.Collections.Generic.HashSet[int]'
$walProc = $null
$walStopPath = ''
$walPidPath = ''
$launcherA = $null
$launcherB2 = $null
$dataA = ''
$appA = ''
$runA = ''
$dataB2 = ''
$appB2 = ''
$runB2 = ''
$drillFailed = $false

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Read-Utf8Trim([string]$Path) {
  return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF).Trim()
}

function Get-ObjProp($Obj, [string]$Name) {
  if ($null -eq $Obj) { return $null }
  $prop = $Obj.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $null }
  return $prop.Value
}

function Read-JsonFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) {
    throw "ASSERTION FAILED: $Message"
  }
}

function Assert-Equal($Actual, $Expected, [string]$Label) {
  if ($Actual -is [string] -and $Expected -is [string]) {
    if (-not [string]::Equals($Actual, $Expected, [StringComparison]::Ordinal)) {
      throw "ASSERTION FAILED [$Label]: expected='$Expected', actual='$Actual'"
    }
    return
  }
  if ($Actual -ne $Expected) {
    throw "ASSERTION FAILED [$Label]: expected='$Expected', actual='$Actual'"
  }
}

function Assert-Contains([string]$Haystack, [string]$Needle, [string]$Label) {
  if ($null -eq $Haystack -or -not $Haystack.Contains($Needle)) {
    throw "ASSERTION FAILED [$Label]: missing expected substring '$Needle'"
  }
}

function Decode-ReleaseJson([string]$B64) {
  $bytes = [Convert]::FromBase64String($B64)
  $json = [Text.Encoding]::UTF8.GetString($bytes)
  return ($json | ConvertFrom-Json)
}

function Resolve-OldReleaseNode([object]$OldRel, [object]$OldWin) {
  $oldNodeRaw = Get-ObjProp $OldRel 'node'
  $oldNodeVer = if ($null -eq $oldNodeRaw) { '' } else { [string]$oldNodeRaw }
  $oldNodeShaRaw = Get-ObjProp $OldWin 'nodeSha256'
  $oldNodeSha = if ($null -eq $oldNodeShaRaw) { '' } else { ([string]$oldNodeShaRaw).ToLowerInvariant() }
  $zeroSha = '0' * 64
  if ($oldNodeVer -eq '') {
    Assert-Equal $oldNodeSha $zeroSha 'old release nodeSha256 must be 64 zeros when node version is empty'
    return [PSCustomObject]@{
      NodeVer = ''
      NodeSha = $oldNodeSha
      HasNode = $false
    }
  }
  Assert-True (-not [string]::IsNullOrWhiteSpace($oldNodeVer)) 'old release node version must be empty or non-whitespace'
  Assert-True ($oldNodeSha -ne $zeroSha) 'old release nodeSha256 must not be 64 zeros when node version is non-empty'
  return [PSCustomObject]@{
    NodeVer = $oldNodeVer
    NodeSha = $oldNodeSha
    HasNode = $true
  }
}

function Get-Sha256Lower([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-PeMachine([string]$Path) {
  Assert-True (Test-Path -LiteralPath $Path) "PE file missing: $Path"
  $fs = [IO.File]::OpenRead($Path)
  try {
    $br = New-Object IO.BinaryReader($fs)
    Assert-True ($fs.Length -ge 0x40) "File too short for PE header: $Path"
    $mz = $br.ReadUInt16()
    Assert-Equal $mz 0x5A4D "MZ signature ($Path)"
    $null = $fs.Seek(0x3C, [IO.SeekOrigin]::Begin)
    $peOff = $br.ReadUInt32()
    Assert-True ($peOff -ge 0x40 -and ([int64]$peOff + 6) -le $fs.Length) "Invalid PE offset $peOff in $Path"
    $null = $fs.Seek([int64]$peOff, [IO.SeekOrigin]::Begin)
    $peSig = $br.ReadUInt32()
    Assert-Equal $peSig 0x00004550 "PE signature ($Path)"
    return [int]$br.ReadUInt16()
  } finally {
    $fs.Dispose()
  }
}

function Assert-PeX64([string]$Path) {
  $machine = Get-PeMachine $Path
  $hex = ('0x{0:X4}' -f $machine)
  Assert-Equal $machine 0x8664 "PE machine x64 for $Path (got $hex)"
  Write-Host "PE_OK x64 ($hex): $Path"
}

function Read-ApplyMarker([string]$ExePath) {
  $bytes = [IO.File]::ReadAllBytes($ExePath)
  $ascii = [Text.Encoding]::ASCII.GetString($bytes)
  $m = [regex]::Match($ascii, 'stillfail-station-apply-abi=([0-9]+);rev=([0-9]+);')
  Assert-True $m.Success "Missing stillfail-station-apply-abi marker in $ExePath"
  return [PSCustomObject]@{
    Text = $m.Value
    Abi  = [int]$m.Groups[1].Value
    Rev  = [int]$m.Groups[2].Value
  }
}

function Read-TemplateRev([string]$ScriptPath) {
  Assert-True (Test-Path -LiteralPath $ScriptPath) "Installer script missing: $ScriptPath"
  $lines = [IO.File]::ReadAllLines($ScriptPath, [Text.Encoding]::UTF8)
  $limit = [Math]::Min($lines.Length, 25)
  for ($i = 0; $i -lt $limit; $i++) {
    $line = $lines[$i].TrimStart([char]0xFEFF).TrimEnd([char]13)
    if ($line.StartsWith('# STILLFAIL_SERVICE_TEMPLATE_REV=')) {
      return $line.Substring('# STILLFAIL_SERVICE_TEMPLATE_REV='.Length).Trim()
    }
  }
  return ''
}

function Expand-ZipRootStillfail([string]$ZipPath, [string]$ExtractTemp, [string]$DestDir) {
  if (Test-Path -LiteralPath $ExtractTemp) {
    Remove-Item -LiteralPath $ExtractTemp -Recurse -Force
  }
  if (Test-Path -LiteralPath $DestDir) {
    Remove-Item -LiteralPath $DestDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $ExtractTemp -Force | Out-Null
  [IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $ExtractTemp)
  $inner = Join-Path $ExtractTemp 'stillfail'
  Assert-True (Test-Path -LiteralPath $inner -PathType Container) "Expected top-level stillfail/ in $ZipPath"
  $destParent = Split-Path -Parent $DestDir
  if ($destParent -and -not (Test-Path -LiteralPath $destParent)) {
    New-Item -ItemType Directory -Path $destParent -Force | Out-Null
  }
  Move-Item -LiteralPath $inner -Destination $DestDir
  Remove-Item -LiteralPath $ExtractTemp -Recurse -Force
}

function Quote-WinArg([string]$Value) {
  if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') {
    return $Value
  }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Invoke-Native([string]$ExePath, [string[]]$ArgsList) {
  Assert-True (Test-Path -LiteralPath $ExePath -PathType Leaf) "Executable missing: $ExePath"
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $global:LASTEXITCODE = -1
    $output = @(& $ExePath @ArgsList 2>&1 | ForEach-Object { [string]$_ })
    $exitCode = [int]$LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  return [PSCustomObject]@{
    ExitCode = $exitCode
    Lines    = $output
    Text     = ($output -join "`n")
  }
}

function Wait-StationJson(
  [string]$StationJsonPath,
  [string]$ExpectedVersion,
  [Diagnostics.Process]$LauncherProc,
  [string]$StdoutPath,
  [string]$StderrPath,
  [int]$TimeoutSec = 45
) {
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
  $lastRaw = ''
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($LauncherProc -and $LauncherProc.HasExited) {
      $outText = if (Test-Path -LiteralPath $StdoutPath) { [IO.File]::ReadAllText($StdoutPath, [Text.Encoding]::UTF8) } else { '' }
      $errText = if (Test-Path -LiteralPath $StderrPath) { [IO.File]::ReadAllText($StderrPath, [Text.Encoding]::UTF8) } else { '' }
      throw "Launcher exited early (code=$($LauncherProc.ExitCode)) waiting for $StationJsonPath.`nSTDOUT:`n$outText`nSTDERR:`n$errText"
    }
    if (Test-Path -LiteralPath $StationJsonPath) {
      $sj = Read-JsonFile $StationJsonPath
      if ($null -ne $sj) {
        $lastRaw = ($sj | ConvertTo-Json -Compress -Depth 5)
        $ver = [string](Get-ObjProp $sj 'version')
        $spid = [int64](Get-ObjProp $sj 'pid')
        $startedAt = [int64](Get-ObjProp $sj 'startedAt')
        $handoff = [int64](Get-ObjProp $sj 'handoff')
        $renew = [int64](Get-ObjProp $sj 'renew')
        if ($ver -eq $ExpectedVersion -and $spid -gt 1 -and $startedAt -gt 0 -and $handoff -eq 1 -and $renew -eq 1) {
          return $sj
        }
      }
    }
    Start-Sleep -Milliseconds 200
  }
  throw "Timed out after ${TimeoutSec}s waiting for station.json version=$ExpectedVersion at $StationJsonPath (last=$lastRaw)"
}

function Write-RunMetadata(
  [string]$RunDir,
  [string]$RunId,
  [string]$FallbackScript,
  [string]$MarkerPath,
  [string]$TargetVersion
) {
  $startedObj = [ordered]@{
    run = $RunId
    at  = [int64]$RunId
  }
  $startedJson = ConvertTo-Json -InputObject $startedObj -Compress
  Assert-Contains $startedJson ('"run":"' + $RunId + '"') 'update.started run format'
  Write-Utf8NoBom (Join-Path $RunDir 'update.started') ($startedJson + "`n")

  $pair = New-Object 'System.Collections.Generic.List[string]'
  $pair.Add('FALLBACK_MARKER')
  $pair.Add($MarkerPath)
  $givenList = New-Object 'System.Collections.Generic.List[object]'
  $givenList.Add($pair)
  $fbObj = [ordered]@{
    script  = $FallbackScript
    given   = $givenList
    version = $TargetVersion
    at      = [int64]$RunId
    run     = $RunId
  }
  $fbJson = ConvertTo-Json -InputObject $fbObj -Compress -Depth 5
  Assert-Contains $fbJson '[["FALLBACK_MARKER",' 'update.fallback given 2-tuple array'
  $fbParsed = ($fbJson | ConvertFrom-Json)
  Assert-Equal @($fbParsed.given).Count 1 'update.fallback given outer length'
  Assert-Equal @($fbParsed.given[0]).Count 2 'update.fallback given tuple length'
  Write-Utf8NoBom (Join-Path $RunDir "update.fallback.$RunId.json") ($fbJson + "`n")
}

function Stop-ExactPid([int]$TargetPid) {
  if ($TargetPid -le 0 -or $TargetPid -eq $PID) { return }
  $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return }
  try {
    Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
  } catch {}
  try {
    $null = $proc.WaitForExit(5000)
  } catch {}
}

function Stop-WorkProcesses {
  if ($walStopPath -and (Test-Path -LiteralPath $work)) {
    try { Write-Utf8NoBom $walStopPath "stop`n" } catch {}
  }
  if ($walProc) {
    try {
      if (-not $walProc.HasExited) {
        $null = $walProc.WaitForExit(2000)
      }
    } catch {}
  }
  if ($walPidPath -and (Test-Path -LiteralPath $walPidPath)) {
    try {
      $childWalPid = 0
      if ([int]::TryParse((Read-Utf8Trim $walPidPath), [ref]$childWalPid)) {
        Stop-ExactPid $childWalPid
      }
    } catch {}
  }
  if ($walProc) {
    Stop-ExactPid $walProc.Id
  }
  $stationJsonCandidates = @()
  if ($runA) { $stationJsonCandidates += (Join-Path $runA 'station.json') }
  if ($runB2) { $stationJsonCandidates += (Join-Path $runB2 'station.json') }
  foreach ($sjPath in $stationJsonCandidates) {
    if (Test-Path -LiteralPath $sjPath) {
      $sj = Read-JsonFile $sjPath
      if ($null -ne $sj) {
        $spid = [int64](Get-ObjProp $sj 'pid')
        if ($spid -gt 1 -and $spid -le [int]::MaxValue) {
          $null = $trackedPids.Add([int]$spid)
        }
      }
    }
  }
  foreach ($p in @($trackedPids)) {
    Stop-ExactPid $p
  }
  try {
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    foreach ($pr in $procs) {
      $exePath = [string]$pr.ExecutablePath
      if (-not [string]::IsNullOrEmpty($exePath) -and $exePath.StartsWith($workPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        Stop-ExactPid ([int]$pr.ProcessId)
      }
    }
  } catch {}
}

function Dump-Diag([string]$Label, [string]$Path) {
  if ($Path -and (Test-Path -LiteralPath $Path)) {
    Write-Host "--- DIAG $Label ($Path) ---"
    try {
      Write-Host ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8))
    } catch {
      Write-Host "(unreadable: $_)"
    }
  }
}

try {
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  $dlDir = Join-Path $work 'dl'
  New-Item -ItemType Directory -Path $dlDir -Force | Out-Null
  Write-Host "WORK=$work"
  Write-Host "MANIFEST_URL=$ManifestUrl"

  # ---- Step 1: Download, verify signature, ABI markers, PE headers, template rev, rescue, node ----
  Write-Host '=== Step 1: Download and verify signed win32-x64 packages ==='
  $manifestPath = Join-Path $dlDir 'station.json'
  Invoke-WebRequest -Uri $ManifestUrl -OutFile $manifestPath -MaximumRedirection 5

  $feed = Read-JsonFile $manifestPath
  Assert-True ($null -ne $feed) "Failed to parse $manifestPath"
  $earlier = @(Get-ObjProp $feed 'earlier')
  Assert-True ($earlier.Count -ge 1) 'station.json earlier[] is empty'

  $newRel = Decode-ReleaseJson ([string]$feed.release)
  $oldRel = Decode-ReleaseJson ([string]$earlier[0].release)

  $newVer = [string]$newRel.version
  $newBuild = [string]$newRel.build
  $newCommit = [string]$newRel.commit
  $newNodeRaw = Get-ObjProp $newRel 'node'
  $newNodeVer = if ($null -eq $newNodeRaw) { '' } else { [string]$newNodeRaw }
  $newWin = $newRel.builds.'win32-x64'
  Assert-True ($null -ne $newWin) 'New release missing builds.win32-x64'
  $newSha = ([string]$newWin.sha256).ToLowerInvariant()
  $newNodeShaRaw = Get-ObjProp $newWin 'nodeSha256'
  $newNodeSha = if ($null -eq $newNodeShaRaw) { '' } else { ([string]$newNodeShaRaw).ToLowerInvariant() }

  $oldVer = [string]$oldRel.version
  $oldBuild = [string]$oldRel.build
  $oldCommit = [string]$oldRel.commit
  $oldWin = $oldRel.builds.'win32-x64'
  Assert-True ($null -ne $oldWin) 'Old release missing builds.win32-x64'
  $oldSha = ([string]$oldWin.sha256).ToLowerInvariant()
  $oldNodeInfo = Resolve-OldReleaseNode $oldRel $oldWin
  $oldNodeVer = $oldNodeInfo.NodeVer
  $oldNodeSha = $oldNodeInfo.NodeSha
  $oldHasNode = [bool]$oldNodeInfo.HasNode

  Write-Host "NEW: version=$newVer build=$newBuild commit=$newCommit node='$newNodeVer' nodeSha256=$newNodeSha sha256=$newSha"
  Write-Host "OLD: version=$oldVer build=$oldBuild commit=$oldCommit node='$oldNodeVer' nodeSha256=$oldNodeSha hasNode=$oldHasNode sha256=$oldSha"

  Assert-Equal $newNodeVer '' 'new release node version must be empty'
  Assert-Equal $newNodeSha ('0' * 64) 'new release nodeSha256 must be 64 zeros'

  $origin = ([Uri]$ManifestUrl).GetLeftPart([UriPartial]::Authority)
  $newZipUrl = "$origin/releases/stillfail-station-win32-x64.zip"
  $oldZipUrl = "$origin/releases/station/archive/stable/$($oldBuild)-$($oldSha)-win32-x64.zip"
  $newZip = Join-Path $dlDir 'new.zip'
  $oldZip = Join-Path $dlDir 'old.zip'

  Write-Host "Downloading NEW: $newZipUrl"
  Invoke-WebRequest -Uri $newZipUrl -OutFile $newZip -MaximumRedirection 5
  Write-Host "Downloading OLD: $oldZipUrl"
  Invoke-WebRequest -Uri $oldZipUrl -OutFile $oldZip -MaximumRedirection 5

  $gotNewSha = Get-Sha256Lower $newZip
  $gotOldSha = Get-Sha256Lower $oldZip
  Assert-Equal $gotNewSha $newSha 'new.zip sha256'
  Assert-Equal $gotOldSha $oldSha 'old.zip sha256'
  Write-Host "SHA256_OK new=$gotNewSha old=$gotOldSha"

  $dataA = Join-Path $work 'data'
  $appA = Join-Path $dataA 'app'
  $runA = Join-Path $dataA 'run'
  $inspectNew = Join-Path $work 'inspect-new'
  New-Item -ItemType Directory -Path $runA -Force | Out-Null

  Expand-ZipRootStillfail $oldZip (Join-Path $work 'extract-old') $appA
  Expand-ZipRootStillfail $newZip (Join-Path $work 'extract-new') $inspectNew

  $oldUpdaterExe = Join-Path $appA 'station\stillfail-updater.exe'
  $newUpdaterExe = Join-Path $inspectNew 'station\stillfail-updater.exe'

  # 1.1 verify-manifest
  $vmRes = Invoke-Native $newUpdaterExe @(
    'verify-manifest',
    '--manifest', $manifestPath,
    '--kind', 'stillfail-station-release',
    '--platform', 'win32-x64'
  )
  Write-Host "verify-manifest output: $($vmRes.Text)"
  Assert-Equal $vmRes.ExitCode 0 'verify-manifest exit code'
  $vmJson = ($vmRes.Text | ConvertFrom-Json)
  Assert-Equal ([bool](Get-ObjProp $vmJson 'ok')) $true 'verify-manifest ok == true'
  $vmKeyId = [string](Get-ObjProp $vmJson 'keyId')
  Assert-True (-not [string]::IsNullOrWhiteSpace($vmKeyId)) 'verify-manifest keyId non-empty'

  # 1.2 apply-abi marker scan
  $oldMarker = Read-ApplyMarker $oldUpdaterExe
  $newMarker = Read-ApplyMarker $newUpdaterExe
  Write-Host "OLD_APPLY_MARKER=$($oldMarker.Text) (abi=$($oldMarker.Abi) rev=$($oldMarker.Rev))"
  Write-Host "NEW_APPLY_MARKER=$($newMarker.Text) (abi=$($newMarker.Abi) rev=$($newMarker.Rev))"

  # 1.3 PE machine x64 check
  foreach ($pePath in @(
    (Join-Path $appA 'mesh\target\release\stillfail-station.exe'),
    $oldUpdaterExe,
    (Join-Path $appA 'station\stillfail-station-pion.exe'),
    (Join-Path $inspectNew 'mesh\target\release\stillfail-station.exe'),
    $newUpdaterExe,
    (Join-Path $inspectNew 'station\stillfail-station-pion.exe')
  )) {
    Assert-PeX64 $pePath
  }

  # 1.4 service-template-rev
  $oldTplRev = Read-TemplateRev (Join-Path $appA 'bin\install.en.ps1')
  $newTplRev = Read-TemplateRev (Join-Path $inspectNew 'bin\install.en.ps1')
  Write-Host "SERVICE_TEMPLATE_REV old='$oldTplRev' new='$newTplRev'"
  if ($oldTplRev -ne '' -and $newTplRev -ne '') {
    Assert-Equal $oldTplRev $newTplRev 'service template revision mismatch between old and new'
  }
  $tplRev = if ($oldTplRev -ne '') { $oldTplRev } elseif ($newTplRev -ne '') { $newTplRev } else { '1' }
  Write-Utf8NoBom (Join-Path $runA 'service-template-rev') ($tplRev + "`n")

  # 1.5 stillfail-rescue.exe
  $rescueDirA = Join-Path $dataA 'rescue\bin\current'
  New-Item -ItemType Directory -Path $rescueDirA -Force | Out-Null
  $newRescueSrc = Join-Path $inspectNew 'rescue\stillfail-rescue.exe'
  $oldRescueSrc = Join-Path $appA 'rescue\stillfail-rescue.exe'
  $rescueSrc = if (Test-Path -LiteralPath $newRescueSrc) { $newRescueSrc } elseif (Test-Path -LiteralPath $oldRescueSrc) { $oldRescueSrc } else { '' }
  Assert-True ($rescueSrc -ne '') 'stillfail-rescue.exe missing in both new and old packages'
  Copy-Item -LiteralPath $rescueSrc -Destination (Join-Path $rescueDirA 'stillfail-rescue.exe') -Force
  Write-Host "RESCUE_READY from $rescueSrc"

  # 1.6 cached x64 node.exe (legacy-Node old release only) + stale v20.11.0
  $appNodeDir = Join-Path $appA 'node'
  $appNodeExe = Join-Path $appNodeDir 'node.exe'
  $expectedNodeSha = ''
  $staleNodeDir = Join-Path $dataA 'node\v20.11.0'
  if ($oldHasNode) {
    $nodeCmd = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $runnerNodeExe = $nodeCmd.Source
    Assert-PeX64 $runnerNodeExe
    $cachedNodeDir = Join-Path $dataA "node\v$oldNodeVer"
    $cachedNodeExe = Join-Path $cachedNodeDir 'node.exe'
    New-Item -ItemType Directory -Path $cachedNodeDir -Force | Out-Null
    New-Item -ItemType Directory -Path $appNodeDir -Force | Out-Null
    Copy-Item -LiteralPath $runnerNodeExe -Destination $cachedNodeExe -Force
    Copy-Item -LiteralPath $runnerNodeExe -Destination $appNodeExe -Force
    $expectedNodeSha = Get-Sha256Lower $cachedNodeExe
    Write-Host "NODE_CACHED path=$cachedNodeExe sha256=$expectedNodeSha"
    Assert-True ($oldNodeVer -ne '20.11.0') 'oldNodeVer collides with stale pruning sentinel v20.11.0'
  } else {
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $appA 'NODE_VERSION'))) 'old zero-Node release must not contain NODE_VERSION'
    Assert-True (-not (Test-Path -LiteralPath $appNodeDir)) 'old zero-Node release must not contain app/node'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $inspectNew 'NODE_VERSION'))) 'new zero-Node release must not contain NODE_VERSION'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $inspectNew 'node'))) 'new zero-Node release must not contain node/'
    Write-Host 'NODE_CACHED skipped (old release is zero-Node)'
  }
  New-Item -ItemType Directory -Path $staleNodeDir -Force | Out-Null
  Write-Utf8NoBom (Join-Path $staleNodeDir 'node.exe') 'stale'

  # ---- Step 2: Live WAL (3 running turns) + real outer stillfail-station.exe launcher ----
  Write-Host '=== Step 2: Start live SQLite WAL holder and old launcher ==='
  $pyCandidates = @(Get-Command python, python3 -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch '\\WindowsApps\\' })
  if ($pyCandidates.Count -eq 0) {
    $pyCandidates = @(Get-Command python, python3 -CommandType Application -ErrorAction SilentlyContinue)
  }
  Assert-True ($pyCandidates.Count -gt 0) 'python/python3 not found on PATH'
  $pyExe = $pyCandidates[0].Source
  Write-Host "PYTHON=$pyExe"

  $dbPath = Join-Path $dataA 'sessions.db'
  $walFile = "$dbPath-wal"
  $walReadyPath = Join-Path $work 'wal.ready'
  $walStopPath = Join-Path $work 'wal.stop'
  $walPidPath = Join-Path $work 'wal.pid'
  $walOutPath = Join-Path $work 'wal.out'
  $walErrPath = Join-Path $work 'wal.err'
  $walScriptPath = Join-Path $work 'hold-wal.py'

  $walScript = @'
import os
import sqlite3
import sys
import time

db_path, ready_path, stop_path, pid_path = sys.argv[1:5]
with open(pid_path, "w", encoding="ascii") as f:
    f.write(str(os.getpid()))

c1 = sqlite3.connect(db_path, isolation_level=None)
c1.execute("PRAGMA journal_mode=WAL")
c1.execute("PRAGMA wal_autocheckpoint=0")
c1.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, running INTEGER, archived_at INTEGER)")
c1.executemany(
    "INSERT INTO sessions VALUES (?, ?, ?)",
    [("t1", 1, None), ("t2", 1, None), ("t3", 1, None), ("t4", 0, None), ("t5", 1, 1700000000)],
)

c2 = sqlite3.connect(db_path, isolation_level=None)
c2.execute("BEGIN")
cnt = c2.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
if cnt != 5:
    raise RuntimeError(f"unexpected row count: {cnt}")

with open(ready_path, "w", encoding="ascii") as f:
    f.write("ready\n")

deadline = time.monotonic() + 180.0
while time.monotonic() < deadline and not os.path.exists(stop_path):
    time.sleep(0.2)

c2.close()
c1.close()
'@
  Write-Utf8NoBom $walScriptPath ($walScript + "`n")

  $walArgs = @(
    '-u',
    (Quote-WinArg $walScriptPath),
    (Quote-WinArg $dbPath),
    (Quote-WinArg $walReadyPath),
    (Quote-WinArg $walStopPath),
    (Quote-WinArg $walPidPath)
  )
  $walProc = Start-Process -FilePath $pyExe -ArgumentList $walArgs -RedirectStandardOutput $walOutPath -RedirectStandardError $walErrPath -NoNewWindow -PassThru
  $null = $trackedPids.Add($walProc.Id)

  $walDeadline = [DateTime]::UtcNow.AddSeconds(15)
  while ([DateTime]::UtcNow -lt $walDeadline) {
    if ($walProc.HasExited) {
      $wErr = if (Test-Path -LiteralPath $walErrPath) { [IO.File]::ReadAllText($walErrPath, [Text.Encoding]::UTF8) } else { '' }
      throw "WAL helper exited early (code=$($walProc.ExitCode)): $wErr"
    }
    if (Test-Path -LiteralPath $walReadyPath) { break }
    Start-Sleep -Milliseconds 100
  }
  Assert-True (Test-Path -LiteralPath $walReadyPath) 'WAL helper did not become ready within 15s'
  Assert-True (Test-Path -LiteralPath $walFile) 'sessions.db-wal missing'
  $walSize = (Get-Item -LiteralPath $walFile).Length
  Assert-True ($walSize -gt 0) "sessions.db-wal must be non-empty (got $walSize)"
  Write-Host "WAL_READY bytes=$walSize"

  $launcherAOut = Join-Path $work 'launcher-a.out'
  $launcherAErr = Join-Path $work 'launcher-a.err'
  [Environment]::SetEnvironmentVariable('STILLFAIL_DATA', $dataA)
  [Environment]::SetEnvironmentVariable('STILLFAIL_UPDATER_HANDED', $null)
  [Environment]::SetEnvironmentVariable('STILLFAIL_INSTALLER_HANDED', $null)

  $launcherAExe = Join-Path $appA 'mesh\target\release\stillfail-station.exe'
  $launcherAArgs = @('run', '--app', (Quote-WinArg $appA), '--data', (Quote-WinArg $dataA), '--port', '0')
  $launcherA = Start-Process -FilePath $launcherAExe -ArgumentList $launcherAArgs -RedirectStandardOutput $launcherAOut -RedirectStandardError $launcherAErr -NoNewWindow -PassThru
  $null = $trackedPids.Add($launcherA.Id)

  $stationJsonA = Join-Path $runA 'station.json'
  $sj1 = Wait-StationJson $stationJsonA $oldVer $launcherA $launcherAOut $launcherAErr 45
  $started1 = [int64]$sj1.startedAt
  $null = $trackedPids.Add([int]$sj1.pid)
  Write-Host "LAUNCHER_A_READY station.json=$($sj1 | ConvertTo-Json -Compress -Depth 5)"

  $fallbackScript = Join-Path $work 'fallback-marker.ps1'
  Write-Utf8NoBom $fallbackScript "Set-Content -LiteralPath `$env:FALLBACK_MARKER -Value 'fallback-triggered' -Encoding ASCII`n"

  # ---- Step 3: Drill A (old -> new) ----
  Write-Host "=== Step 3: Drill A ($oldVer -> $newVer) ==="
  $markerA = Join-Path $work 'fallback-a.marker'
  $logA = Join-Path $runA 'update-a.log'
  $applyExeA = Join-Path $runA 'stillfail-apply.exe'
  Write-RunMetadata $runA '3001' $fallbackScript $markerA $newVer
  Copy-Item -LiteralPath $oldUpdaterExe -Destination $applyExeA -Force

  $swA = [Diagnostics.Stopwatch]::StartNew()
  $resA = Invoke-Native $applyExeA @(
    'station-apply',
    '--data', $dataA,
    '--app', $appA,
    '--archive', $newZip,
    '--sha256', $newSha,
    '--channel', 'stable',
    '--run', '3001',
    '--handoff-wait-ms', '45000',
    '--poll-ms', '50',
    '--log', $logA,
    '--write-exit'
  )
  $swA.Stop()
  Write-Host "DRILL_A_MS=$($swA.ElapsedMilliseconds) EXIT=$($resA.ExitCode)"
  if ($resA.Text) { Write-Host "DRILL_A_STDIO:`n$($resA.Text)" }
  $logAText = if (Test-Path -LiteralPath $logA) { [IO.File]::ReadAllText($logA, [Text.Encoding]::UTF8) } else { '' }
  Write-Host "UPDATE_A_LOG:`n$logAText"
  $sj2Raw = if (Test-Path -LiteralPath $stationJsonA) { [IO.File]::ReadAllText($stationJsonA, [Text.Encoding]::UTF8) } else { '' }
  Write-Host "STATION_JSON_AFTER_A=$sj2Raw"

  Assert-Equal $resA.ExitCode 0 'Drill A exit code'
  Assert-Equal (Read-Utf8Trim (Join-Path $runA 'update.exit.3001')) '0' 'Drill A update.exit.3001'
  Assert-Equal (Read-Utf8Trim (Join-Path $appA 'BUILD')) $newBuild 'Drill A BUILD'
  Assert-Equal (Read-Utf8Trim (Join-Path $appA 'VERSION')) $newCommit 'Drill A VERSION'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $appA 'NODE_VERSION'))) 'Drill A NODE_VERSION must be absent'
  if ($oldHasNode) {
    Assert-Equal (Get-Sha256Lower $appNodeExe) $expectedNodeSha 'Drill A preserved app/node/node.exe SHA-256'
  } else {
    Assert-True (-not (Test-Path -LiteralPath $appNodeDir)) 'Drill A zero-Node upgrade must not create app/node'
  }
  Assert-True (-not (Test-Path -LiteralPath $staleNodeDir)) 'Drill A must prune stale node/v20.11.0'
  Assert-True (-not (Test-Path -LiteralPath $markerA)) 'Drill A fallback marker must not exist'
  Assert-Contains $logAText 'handoff succeeded' 'Drill A log handoff succeeded'
  if ($oldMarker.Abi -ne $newMarker.Abi) {
    if ($newMarker.Abi -gt $oldMarker.Abi) {
      Assert-Contains $logAText 'relaying to staged updater' 'Drill A cross-ABI relay'
    } else {
      Write-Host "NOTE: oldAbi=$($oldMarker.Abi) > newAbi=$($newMarker.Abi); pass-2 relay only runs when staged_abi > current_abi"
    }
  }
  $sj2 = Read-JsonFile $stationJsonA
  Assert-True ($null -ne $sj2) 'Drill A station.json readable'
  Assert-Equal ([string]$sj2.version) $newVer 'Drill A station.json version'
  $started2 = [int64]$sj2.startedAt
  Assert-True ($started2 -gt $started1) "Drill A startedAt ($started2) must be > $started1"
  $null = $trackedPids.Add([int]$sj2.pid)
  $liveLauncherA = Get-Process -Id ([int]$sj2.pid) -ErrorAction Stop
  Assert-True (-not $liveLauncherA.HasExited) 'Drill A new launcher PID must be alive'
  Write-Host "LAUNCHER_A_AFTER_DRILL_A oldPid=$($launcherA.Id) newPid=$([int]$sj2.pid) renewedFrom=$(Get-ObjProp $sj2 'renewedFrom')"

  Assert-True ((Test-Path -LiteralPath $walFile) -and (Get-Item -LiteralPath $walFile).Length -gt 0) 'sessions.db-wal still active before running-turns check'
  $newPionExeA = Join-Path $appA 'station\stillfail-station-pion.exe'
  $turnsRes = Invoke-Native $newPionExeA @('--internal-running-turns', $dbPath)
  Write-Host "RUNNING_TURNS exit=$($turnsRes.ExitCode) out='$($turnsRes.Text.Trim())'"
  Assert-Equal $turnsRes.ExitCode 0 '--internal-running-turns exit code'
  Assert-Equal $turnsRes.Text.Trim() '3' '--internal-running-turns live WAL count'

  # ---- Step 4: Drill B1 (new -> old) ----
  $b1Mode = if ($oldHasNode) { 'cached node' } else { 'zero-Node rollback' }
  Write-Host "=== Step 4: Drill B1 ($newVer -> $oldVer, $b1Mode) ==="
  $sj2Ready = Wait-StationJson $stationJsonA $newVer $liveLauncherA $launcherAOut $launcherAErr 15
  $started2 = [int64]$sj2Ready.startedAt
  $markerB1 = Join-Path $work 'fallback-b1.marker'
  $logB1 = Join-Path $runA 'update-b1.log'
  Write-RunMetadata $runA '3002' $fallbackScript $markerB1 $oldVer
  Copy-Item -LiteralPath (Join-Path $appA 'station\stillfail-updater.exe') -Destination $applyExeA -Force

  $swB1 = [Diagnostics.Stopwatch]::StartNew()
  $resB1 = Invoke-Native $applyExeA @(
    'station-apply',
    '--data', $dataA,
    '--app', $appA,
    '--archive', $oldZip,
    '--sha256', $oldSha,
    '--channel', 'stable',
    '--run', '3002',
    '--handoff-wait-ms', '45000',
    '--poll-ms', '50',
    '--log', $logB1,
    '--write-exit'
  )
  $swB1.Stop()
  Write-Host "DRILL_B1_MS=$($swB1.ElapsedMilliseconds) EXIT=$($resB1.ExitCode)"
  if ($resB1.Text) { Write-Host "DRILL_B1_STDIO:`n$($resB1.Text)" }
  $logB1Text = if (Test-Path -LiteralPath $logB1) { [IO.File]::ReadAllText($logB1, [Text.Encoding]::UTF8) } else { '' }
  Write-Host "UPDATE_B1_LOG:`n$logB1Text"
  $sj3Raw = if (Test-Path -LiteralPath $stationJsonA) { [IO.File]::ReadAllText($stationJsonA, [Text.Encoding]::UTF8) } else { '' }
  Write-Host "STATION_JSON_AFTER_B1=$sj3Raw"

  Assert-Equal $resB1.ExitCode 0 'Drill B1 exit code'
  Assert-Equal (Read-Utf8Trim (Join-Path $runA 'update.exit.3002')) '0' 'Drill B1 update.exit.3002'
  Assert-Equal (Read-Utf8Trim (Join-Path $appA 'BUILD')) $oldBuild 'Drill B1 BUILD'
  Assert-Equal (Read-Utf8Trim (Join-Path $appA 'VERSION')) $oldCommit 'Drill B1 VERSION'
  if ($oldHasNode) {
    Assert-Equal (Read-Utf8Trim (Join-Path $appA 'NODE_VERSION')) $oldNodeVer 'Drill B1 NODE_VERSION'
    Assert-Equal (Get-Sha256Lower $appNodeExe) $expectedNodeSha 'Drill B1 app/node/node.exe SHA-256'
  } else {
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $appA 'NODE_VERSION'))) 'Drill B1 NODE_VERSION must be absent for zero-Node old release'
    Assert-True (-not (Test-Path -LiteralPath $appNodeDir)) 'Drill B1 zero-Node rollback must not create app/node'
  }
  Assert-True (-not (Test-Path -LiteralPath $markerB1)) 'Drill B1 fallback marker must not exist'
  Assert-Contains $logB1Text 'handoff succeeded' 'Drill B1 log handoff succeeded'
  $sj3 = Read-JsonFile $stationJsonA
  Assert-True ($null -ne $sj3) 'Drill B1 station.json readable'
  Assert-Equal ([string]$sj3.version) $oldVer 'Drill B1 station.json version'
  $started3 = [int64]$sj3.startedAt
  Assert-True ($started3 -gt $started2) "Drill B1 startedAt ($started3) must be > $started2"
  $null = $trackedPids.Add([int]$sj3.pid)
  $liveLauncherB1 = Get-Process -Id ([int]$sj3.pid) -ErrorAction Stop
  Assert-True (-not $liveLauncherB1.HasExited) 'Drill B1 new launcher PID must be alive'
  Write-Host "LAUNCHER_A_AFTER_DRILL_B1 prevPid=$([int]$sj2.pid) newPid=$([int]$sj3.pid) renewedFrom=$(Get-ObjProp $sj3 'renewedFrom')"

  if ($oldHasNode) {
    # ---- Step 5: Drill B2 (new -> old, missing cached node.exe -> exit 75) ----
    Write-Host "=== Step 5: Drill B2 ($newVer -> $oldVer, missing cached node -> exit 75) ==="
    $dataB2 = Join-Path $work 'b2'
    $appB2 = Join-Path $dataB2 'app'
    $runB2 = Join-Path $dataB2 'run'
    New-Item -ItemType Directory -Path $runB2 -Force | Out-Null

    Expand-ZipRootStillfail $newZip (Join-Path $work 'extract-b2') $appB2
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $dataB2 'node'))) 'b2 must have no node cache'

    $rescueDirB2 = Join-Path $dataB2 'rescue\bin\current'
    New-Item -ItemType Directory -Path $rescueDirB2 -Force | Out-Null
    $b2RescueSrc = Join-Path $appB2 'rescue\stillfail-rescue.exe'
    if (-not (Test-Path -LiteralPath $b2RescueSrc)) {
      $b2RescueSrc = $rescueSrc
    }
    Copy-Item -LiteralPath $b2RescueSrc -Destination (Join-Path $rescueDirB2 'stillfail-rescue.exe') -Force
    Write-Utf8NoBom (Join-Path $runB2 'service-template-rev') ($tplRev + "`n")

    $launcherB2Out = Join-Path $work 'launcher-b2.out'
    $launcherB2Err = Join-Path $work 'launcher-b2.err'
    [Environment]::SetEnvironmentVariable('STILLFAIL_DATA', $dataB2)
    [Environment]::SetEnvironmentVariable('STILLFAIL_UPDATER_HANDED', $null)
    [Environment]::SetEnvironmentVariable('STILLFAIL_INSTALLER_HANDED', $null)

    $launcherB2Exe = Join-Path $appB2 'mesh\target\release\stillfail-station.exe'
    $launcherB2Args = @('run', '--app', (Quote-WinArg $appB2), '--data', (Quote-WinArg $dataB2), '--port', '0')
    $launcherB2 = Start-Process -FilePath $launcherB2Exe -ArgumentList $launcherB2Args -RedirectStandardOutput $launcherB2Out -RedirectStandardError $launcherB2Err -NoNewWindow -PassThru
    $null = $trackedPids.Add($launcherB2.Id)

    $stationJsonB2 = Join-Path $runB2 'station.json'
    $sjB2 = Wait-StationJson $stationJsonB2 $newVer $launcherB2 $launcherB2Out $launcherB2Err 45
    $null = $trackedPids.Add([int]$sjB2.pid)
    Write-Host "LAUNCHER_B2_READY station.json=$($sjB2 | ConvertTo-Json -Compress -Depth 5)"

    $markerB2 = Join-Path $work 'fallback-b2.marker'
    $logB2 = Join-Path $runB2 'update-b2.log'
    $applyExeB2 = Join-Path $runB2 'stillfail-apply.exe'
    Write-RunMetadata $runB2 '3003' $fallbackScript $markerB2 $oldVer
    Copy-Item -LiteralPath (Join-Path $appB2 'station\stillfail-updater.exe') -Destination $applyExeB2 -Force

    $swB2 = [Diagnostics.Stopwatch]::StartNew()
    $resB2 = Invoke-Native $applyExeB2 @(
      'station-apply',
      '--data', $dataB2,
      '--app', $appB2,
      '--archive', $oldZip,
      '--sha256', $oldSha,
      '--channel', 'stable',
      '--run', '3003',
      '--handoff-wait-ms', '45000',
      '--poll-ms', '50',
      '--log', $logB2,
      '--write-exit'
    )
    $swB2.Stop()
    Write-Host "DRILL_B2_MS=$($swB2.ElapsedMilliseconds) EXIT=$($resB2.ExitCode)"
    if ($resB2.Text) { Write-Host "DRILL_B2_STDIO:`n$($resB2.Text)" }
    $logB2Text = if (Test-Path -LiteralPath $logB2) { [IO.File]::ReadAllText($logB2, [Text.Encoding]::UTF8) } else { '' }
    Write-Host "UPDATE_B2_LOG:`n$logB2Text"
    $sjB2AfterRaw = if (Test-Path -LiteralPath $stationJsonB2) { [IO.File]::ReadAllText($stationJsonB2, [Text.Encoding]::UTF8) } else { '' }
    Write-Host "STATION_JSON_AFTER_B2=$sjB2AfterRaw"

    Assert-Equal $resB2.ExitCode 75 'Drill B2 exit code'
    Assert-Equal (Read-Utf8Trim (Join-Path $runB2 'update.exit.3003')) '75' 'Drill B2 update.exit.3003'
    Assert-Contains $logB2Text "cached node.exe missing for v$oldNodeVer" 'Drill B2 log missing cached node'
    Assert-Equal (Read-Utf8Trim (Join-Path $appB2 'BUILD')) $newBuild 'Drill B2 app BUILD untouched'
    Assert-True (-not $launcherB2.HasExited) 'Drill B2 launcher process must still be alive'
    $sjB2After = Read-JsonFile $stationJsonB2
    Assert-True ($null -ne $sjB2After) 'Drill B2 station.json still readable'
    Assert-True ($null -ne (Get-Process -Id ([int]$sjB2After.pid) -ErrorAction SilentlyContinue)) 'Drill B2 station PID must still be alive'

    Write-Host "ALL_DRILLS_PASSED old=$oldVer new=$newVer mode=legacy-node abi=$($oldMarker.Abi)->$($newMarker.Abi) rev=$($oldMarker.Rev)->$($newMarker.Rev) drillA_ms=$($swA.ElapsedMilliseconds) drillB1_ms=$($swB1.ElapsedMilliseconds) drillB2_ms=$($swB2.ElapsedMilliseconds)"
  } else {
    # ---- Step 5: Drill B2 (app/OVERRIDE -> exit 75) & Drill C (old -> new re-upgrade, zero-Node) ----
    Write-Host "=== Step 5: Drill B2 ($oldVer -> $newVer, app/OVERRIDE -> exit 75, zero-Node) ==="
    $sj3Ready = Wait-StationJson $stationJsonA $oldVer $liveLauncherB1 $launcherAOut $launcherAErr 15
    $started3 = [int64]$sj3Ready.startedAt
    Copy-Item -LiteralPath (Join-Path $appA 'station\stillfail-updater.exe') -Destination $applyExeA -Force

    $overridePath = Join-Path $appA 'OVERRIDE'
    $markerB2 = Join-Path $work 'fallback-b2.marker'
    $logB2 = Join-Path $runA 'update-b2.log'
    Write-RunMetadata $runA '3003' $fallbackScript $markerB2 $newVer
    Write-Utf8NoBom $overridePath "override`n"
    try {
      $swB2 = [Diagnostics.Stopwatch]::StartNew()
      $resB2 = Invoke-Native $applyExeA @(
        'station-apply',
        '--data', $dataA,
        '--app', $appA,
        '--archive', $newZip,
        '--sha256', $newSha,
        '--channel', 'stable',
        '--run', '3003',
        '--handoff-wait-ms', '45000',
        '--poll-ms', '50',
        '--log', $logB2,
        '--write-exit'
      )
      $swB2.Stop()
    } finally {
      if (Test-Path -LiteralPath $overridePath) {
        Remove-Item -LiteralPath $overridePath -Force
      }
    }
    Write-Host "DRILL_B2_MS=$($swB2.ElapsedMilliseconds) EXIT=$($resB2.ExitCode)"
    if ($resB2.Text) { Write-Host "DRILL_B2_STDIO:`n$($resB2.Text)" }
    $logB2Text = if (Test-Path -LiteralPath $logB2) { [IO.File]::ReadAllText($logB2, [Text.Encoding]::UTF8) } else { '' }
    Write-Host "UPDATE_B2_LOG:`n$logB2Text"

    Assert-Equal $resB2.ExitCode 75 'Drill B2 exit code'
    Assert-Equal (Read-Utf8Trim (Join-Path $runA 'update.exit.3003')) '75' 'Drill B2 update.exit.3003'
    Assert-Contains $logB2Text 'app/OVERRIDE present' 'Drill B2 log OVERRIDE fallback'
    Assert-Equal (Read-Utf8Trim (Join-Path $appA 'BUILD')) $oldBuild 'Drill B2 app BUILD untouched'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $appA 'NODE_VERSION'))) 'Drill B2 NODE_VERSION must be absent'
    Assert-True (-not (Test-Path -LiteralPath $appNodeDir)) 'Drill B2 must not create app/node'
    Assert-True (-not (Test-Path -LiteralPath $markerB2)) 'Drill B2 fallback marker must not exist'
    Assert-True (-not $liveLauncherB1.HasExited) 'Drill B2 launcher process must still be alive'
    $sj3AfterOverride = Read-JsonFile $stationJsonA
    Assert-True ($null -ne $sj3AfterOverride) 'Drill B2 station.json still readable'
    Assert-True ($null -ne (Get-Process -Id ([int]$sj3AfterOverride.pid) -ErrorAction SilentlyContinue)) 'Drill B2 station PID must still be alive'

    Write-Host "=== Step 6: Drill C ($oldVer -> $newVer, zero-Node re-upgrade after rollback) ==="
    $markerC = Join-Path $work 'fallback-c.marker'
    $logC = Join-Path $runA 'update-c.log'
    Write-RunMetadata $runA '3004' $fallbackScript $markerC $newVer

    $swC = [Diagnostics.Stopwatch]::StartNew()
    $resC = Invoke-Native $applyExeA @(
      'station-apply',
      '--data', $dataA,
      '--app', $appA,
      '--archive', $newZip,
      '--sha256', $newSha,
      '--channel', 'stable',
      '--run', '3004',
      '--handoff-wait-ms', '45000',
      '--poll-ms', '50',
      '--log', $logC,
      '--write-exit'
    )
    $swC.Stop()
    Write-Host "DRILL_C_MS=$($swC.ElapsedMilliseconds) EXIT=$($resC.ExitCode)"
    if ($resC.Text) { Write-Host "DRILL_C_STDIO:`n$($resC.Text)" }
    $logCText = if (Test-Path -LiteralPath $logC) { [IO.File]::ReadAllText($logC, [Text.Encoding]::UTF8) } else { '' }
    Write-Host "UPDATE_C_LOG:`n$logCText"
    $sj4Raw = if (Test-Path -LiteralPath $stationJsonA) { [IO.File]::ReadAllText($stationJsonA, [Text.Encoding]::UTF8) } else { '' }
    Write-Host "STATION_JSON_AFTER_C=$sj4Raw"

    Assert-Equal $resC.ExitCode 0 'Drill C exit code'
    Assert-Equal (Read-Utf8Trim (Join-Path $runA 'update.exit.3004')) '0' 'Drill C update.exit.3004'
    Assert-Equal (Read-Utf8Trim (Join-Path $appA 'BUILD')) $newBuild 'Drill C BUILD'
    Assert-Equal (Read-Utf8Trim (Join-Path $appA 'VERSION')) $newCommit 'Drill C VERSION'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $appA 'NODE_VERSION'))) 'Drill C NODE_VERSION must be absent'
    Assert-True (-not (Test-Path -LiteralPath $appNodeDir)) 'Drill C zero-Node re-upgrade must not create app/node'
    Assert-True (-not (Test-Path -LiteralPath $markerC)) 'Drill C fallback marker must not exist'
    Assert-Contains $logCText 'handoff succeeded' 'Drill C log handoff succeeded'
    $sj4 = Read-JsonFile $stationJsonA
    Assert-True ($null -ne $sj4) 'Drill C station.json readable'
    Assert-Equal ([string]$sj4.version) $newVer 'Drill C station.json version'
    $started4 = [int64]$sj4.startedAt
    Assert-True ($started4 -gt $started3) "Drill C startedAt ($started4) must be > $started3"
    $null = $trackedPids.Add([int]$sj4.pid)
    $liveLauncherC = Get-Process -Id ([int]$sj4.pid) -ErrorAction Stop
    Assert-True (-not $liveLauncherC.HasExited) 'Drill C new launcher PID must be alive'
    Write-Host "LAUNCHER_A_AFTER_DRILL_C prevPid=$([int]$sj3.pid) newPid=$([int]$sj4.pid) renewedFrom=$(Get-ObjProp $sj4 'renewedFrom')"

    Write-Host "ALL_DRILLS_PASSED old=$oldVer new=$newVer mode=zero-node abi=$($oldMarker.Abi)->$($newMarker.Abi) rev=$($oldMarker.Rev)->$($newMarker.Rev) drillA_ms=$($swA.ElapsedMilliseconds) drillB1_ms=$($swB1.ElapsedMilliseconds) drillB2_ms=$($swB2.ElapsedMilliseconds) drillC_ms=$($swC.ElapsedMilliseconds)"
  }
} catch {
  $drillFailed = $true
  Write-Host "ERROR: $_"
  Dump-Diag 'launcher-a.out' (Join-Path $work 'launcher-a.out')
  Dump-Diag 'launcher-a.err' (Join-Path $work 'launcher-a.err')
  Dump-Diag 'launcher-b2.out' (Join-Path $work 'launcher-b2.out')
  Dump-Diag 'launcher-b2.err' (Join-Path $work 'launcher-b2.err')
  Dump-Diag 'wal.err' (Join-Path $work 'wal.err')
  if ($runA) {
    Dump-Diag 'station-a.json' (Join-Path $runA 'station.json')
    Dump-Diag 'update-a.log' (Join-Path $runA 'update-a.log')
    Dump-Diag 'update-b1.log' (Join-Path $runA 'update-b1.log')
    Dump-Diag 'update-b2.log' (Join-Path $runA 'update-b2.log')
    Dump-Diag 'update-c.log' (Join-Path $runA 'update-c.log')
  }
  if ($runB2) {
    Dump-Diag 'station-b2.json' (Join-Path $runB2 'station.json')
    Dump-Diag 'update-b2.log' (Join-Path $runB2 'update-b2.log')
  }
  throw
} finally {
  Stop-WorkProcesses
  [Environment]::SetEnvironmentVariable('STILLFAIL_DATA', $origStillfailData)
  [Environment]::SetEnvironmentVariable('STILLFAIL_UPDATER_HANDED', $origUpdaterHanded)
  [Environment]::SetEnvironmentVariable('STILLFAIL_INSTALLER_HANDED', $origInstallerHanded)
  if (Test-Path -LiteralPath $work) {
    $removed = $false
    for ($attempt = 1; $attempt -le 10; $attempt++) {
      try {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction Stop
        $removed = $true
        break
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }
    if (-not $removed) {
      Write-Warning "Failed to completely remove $work"
      if (-not $drillFailed) {
        throw "Cleanup failed for $work"
      }
    }
  }
}
