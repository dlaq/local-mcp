# LocalMCP Windows Installer (Desktop bundles Electron 45.6 / Node 24.23; CLI requires Node.js >= 24)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$installSw = [System.Diagnostics.Stopwatch]::StartNew()
$Repo = 'dlaq/local-mcp'
$ReleaseBase = "https://github.com/$Repo/releases/latest/download"
$ManifestUrl = "https://raw.githubusercontent.com/$Repo/main/version.json"
$MsiName = 'LocalMCP-win-x64.msi'
$ZipFallbackName = 'LocalMCP-win-x64-portable.zip'
$MsiUrl = "$ReleaseBase/$MsiName"
$ZipFallbackUrl = "$ReleaseBase/$ZipFallbackName"
$SumsUrl = "$ReleaseBase/SHA256SUMS.txt"

$tempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
if (-not $tempRoot) { throw "Cannot resolve TEMP directory." }
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
if (-not $localAppData) { throw "Cannot resolve LOCALAPPDATA directory." }
$canonicalDir = Join-Path $localAppData 'Programs\LocalMCP'
$legacyLowerDir = Join-Path $localAppData 'Programs\local-mcp'
$installPrefixes = @($canonicalDir, $legacyLowerDir) | ForEach-Object { $_.TrimEnd('\').ToLowerInvariant() + '\' }

function ConvertFrom-SumsRaw {
  param(
    [AllowNull()]$Raw
  )
  if ($null -eq $Raw) { return '' }
  $text = if ($Raw -is [byte[]]) {
    [System.Text.Encoding]::UTF8.GetString($Raw)
  } else {
    [string]$Raw
  }
  return $text.TrimStart([char]0xFEFF)
}

function Get-ExpectedSha256FromText {
  param(
    [AllowEmptyString()][string]$SumsText,
    [Parameter(Mandatory = $true)][string]$ArtifactName
  )
  if ([string]::IsNullOrEmpty($SumsText)) { return '' }
  foreach ($line in ($SumsText -split "`r?`n")) {
    $trimmed = $line.Trim()
    if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      if ($Matches[2].Trim() -ieq $ArtifactName) {
        return $Matches[1].ToLowerInvariant()
      }
    }
  }
  return ''
}

function Get-ReleaseSumsText {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$TempRoot,
    [switch]$SkipCurl
  )

  $curlExe = if (-not $SkipCurl) { Get-Command 'curl.exe' -ErrorAction SilentlyContinue } else { $null }
  if ($curlExe) {
    $sumsTempPath = Join-Path $TempRoot ("LocalMCP-SHA256SUMS-$([Guid]::NewGuid().ToString('N')).txt")
    try {
      & $curlExe.Source -fsSL --retry 3 --connect-timeout 15 --output $sumsTempPath $Url 2>$null
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $sumsTempPath)) {
        $fileRaw = Get-Content -LiteralPath $sumsTempPath -Raw -Encoding UTF8
        $text = ConvertFrom-SumsRaw -Raw $fileRaw
        if (-not [string]::IsNullOrWhiteSpace($text)) {
          return $text
        }
      }
    } catch {
    } finally {
      Remove-Item -LiteralPath $sumsTempPath -Force -ErrorAction SilentlyContinue
    }
    Write-Warning "[LocalMCP] curl.exe failed to fetch checksums, falling back to Invoke-WebRequest..."
  }

  $raw = (Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 20).Content
  return (ConvertFrom-SumsRaw -Raw $raw)
}

function Get-AppPkgVer([string]$dir) {
  $pkgPath = Join-Path $dir 'resources\app\package.json'
  if (-not (Test-Path -LiteralPath $pkgPath)) { return [version]'0.0.0' }
  try {
    $raw = (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
    return [version](([string]$raw) -replace '^[^0-9]*', '')
  } catch { return [version]'0.0.0' }
}

function Get-RemoteReleaseVersion {
  param(
    [string]$Url,
    [string]$TempRoot
  )
  $curlExe = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
  if ($curlExe) {
    $tmp = Join-Path $TempRoot ("LocalMCP-ver-$([Guid]::NewGuid().ToString('N')).json")
    try {
      & $curlExe.Source -fsSL --retry 2 --connect-timeout 5 --max-time 8 --output $tmp $Url 2>$null
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $tmp)) {
        $obj = Get-Content -LiteralPath $tmp -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($obj -and $obj.version) {
          return ([string]$obj.version).Trim().TrimStart('v', 'V')
        }
      }
    } catch {} finally {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  }
  try {
    $resp = (Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 6).Content | ConvertFrom-Json
    if ($resp -and $resp.version) {
      return ([string]$resp.version).Trim().TrimStart('v', 'V')
    }
  } catch {}
  return ''
}

function Invoke-SmokeTestExe([string]$exePath, [string]$tempRoot) {
  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return $false }
  $smokeDir = Join-Path $tempRoot ('localmcp-inst-smoke-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $smokeDir | Out-Null
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exePath
    $psi.Arguments = '--smoke-test'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['LOCAL_MCP_SMOKE_DATA_DIR'] = $smokeDir
    $p = [System.Diagnostics.Process]::Start($psi)
    if (-not $p) { return $false }
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(20000)) {
      try { $p.Kill() } catch {}
      return $false
    }
    $p.WaitForExit()
    $out = $outTask.Result
    return ($p.ExitCode -eq 0 -and $out -and $out.Contains('MCP_DESKTOP_SMOKE_OK:'))
  } catch {
    return $false
  } finally {
    Remove-Item -LiteralPath $smokeDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Stop-InstalledLocalMcpProcesses([string[]]$prefixes) {
  foreach ($procName in @('LocalMCP', 'cloudflared', 'frpc', 'Everything', 'cua-driver', 'node')) {
    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {
      $procPath = ''
      try { $procPath = [string]$_.Path } catch {}
      if ($procPath) {
        $normProc = $procPath.ToLowerInvariant()
        if ($prefixes | Where-Object { $normProc.StartsWith($_) }) {
          Write-Host "[LocalMCP] Closing running $procName instance..."
          Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
  for ($i = 0; $i -lt 20; $i++) {
    $still = Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Where-Object {
      $p = ''
      try { $p = [string]$_.Path } catch {}
      $p -and ($prefixes | Where-Object { $p.ToLowerInvariant().StartsWith($_) })
    }
    if (-not $still) { break }
    Start-Sleep -Milliseconds 250
  }
}

function Download-WithResume {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$Destination,
    [switch]$ForceClean
  )

  if ($ForceClean) {
    Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
  }
  $curlExe = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
  if ($curlExe) {
    if ($ForceClean) {
      & $curlExe.Source -fSL --retry 5 --retry-delay 2 --connect-timeout 15 --output $Destination $Url
    } else {
      & $curlExe.Source -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 --output $Destination $Url
    }
    if ($LASTEXITCODE -eq 0) { return }
    if ($LASTEXITCODE -eq 33 -or $LASTEXITCODE -eq 22) {
      Write-Warning "[LocalMCP] Partial download offset rejected (curl exit $LASTEXITCODE); restarting clean download..."
      Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      & $curlExe.Source -fSL --retry 3 --retry-delay 2 --connect-timeout 15 --output $Destination $Url
      if ($LASTEXITCODE -eq 0) { return }
    }
    Write-Warning "[LocalMCP] curl.exe exited with code $LASTEXITCODE, retrying with HttpWebRequest..."
  }

  $maxAttempts = 5
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    $offset = if ((Test-Path -LiteralPath $Destination) -and -not $ForceClean) { (Get-Item -LiteralPath $Destination).Length } else { 0 }
    try {
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.UserAgent = 'LocalMCP-Installer/1.1'
      $req.AllowAutoRedirect = $true
      $req.Timeout = 25000
      $req.ReadWriteTimeout = 25000
      if ($offset -gt 0) {
        $req.AddRange([int64]$offset)
      }
      $resp = $req.GetResponse()
      try {
        $statusCode = [int]$resp.StatusCode
        $mode = if ($statusCode -eq 206 -and $offset -gt 0) { [System.IO.FileMode]::Append } else { [System.IO.FileMode]::Create }
        $inStream = $resp.GetResponseStream()
        $outStream = [System.IO.File]::Open($Destination, $mode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
          $buffer = New-Object byte[] 65536
          while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $outStream.Write($buffer, 0, $read)
          }
        } finally {
          $outStream.Dispose()
          $inStream.Dispose()
        }
        return
      } finally {
        $resp.Dispose()
      }
    } catch {
      if ($_.Exception -and $_.Exception.Message -match '\b416\b') {
        Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      }
      if ($attempt -ge $maxAttempts) { throw }
      Start-Sleep -Seconds ([Math]::Min(8, $attempt * 2))
    }
  }
}

function Get-FileSha256Hex([string]$filePath) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($filePath)
  try {
    $hashBytes = $sha.ComputeHash($fs)
    return ([BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant())
  } finally {
    $fs.Dispose()
    $sha.Dispose()
  }
}

function Download-VerifiedArtifact {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$DestPath,
    [Parameter(Mandatory = $true)][string]$ExpectedHash,
    [Parameter(Mandatory = $true)][string]$Label
  )
  $partPath = "$DestPath.part"
  if (Test-Path -LiteralPath $DestPath) {
    $existingHash = Get-FileSha256Hex $DestPath
    if ($existingHash -eq $ExpectedHash) {
      Write-Host "[LocalMCP] Reusing verified $Label cache."
      return
    }
    Remove-Item -LiteralPath $DestPath -Force -ErrorAction SilentlyContinue
  }
  Write-Host "[LocalMCP] Downloading $Label (resume enabled)..."
  Download-WithResume -Url $Url -Destination $partPath
  Move-Item -LiteralPath $partPath -Destination $DestPath -Force
  $actualHash = Get-FileSha256Hex $DestPath
  if ($actualHash -ne $ExpectedHash) {
    Write-Warning "[LocalMCP] Checksum mismatch for resumed download; cleaning cache and retrying cleanly once..."
    Remove-Item -LiteralPath $DestPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
    Download-WithResume -Url $Url -Destination $partPath -ForceClean
    Move-Item -LiteralPath $partPath -Destination $DestPath -Force
    $actualHash = Get-FileSha256Hex $DestPath
    if ($actualHash -ne $ExpectedHash) {
      Remove-Item -LiteralPath $DestPath -Force -ErrorAction SilentlyContinue
      throw "SHA-256 verification failed for $Label. Expected $ExpectedHash, got $actualHash."
    }
  }
}

Write-Host "[LocalMCP] [1/4] Checking latest release & checksums..."
$canonExePre = Join-Path $canonicalDir 'LocalMCP.exe'
$remoteVer = if ($env:LOCALMCP_FORCE_INSTALL -eq '1') { '' } else { Get-RemoteReleaseVersion -Url $ManifestUrl -TempRoot $tempRoot }
if ($remoteVer -and (Test-Path -LiteralPath $canonExePre)) {
  try {
    $installedVer = Get-AppPkgVer $canonicalDir
    $targetVer = [version]$remoteVer
    if (($installedVer -ge $targetVer) -and (Invoke-SmokeTestExe $canonExePre $tempRoot)) {
      Write-Host "[LocalMCP] Already up to date (v$installedVer) and verified healthy; launching ($($installSw.Elapsed.TotalSeconds.ToString('F1'))s)."
      $runningCanon = Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Where-Object {
        $p = ''; try { $p = [string]$_.Path } catch {}; $p -and $p.Equals($canonExePre, [StringComparison]::OrdinalIgnoreCase)
      }
      if (-not $runningCanon) {
        Start-Process -FilePath $canonExePre -WindowStyle Normal
      }
      return
    }
  } catch {}
}

$sumsText = Get-ReleaseSumsText -Url $SumsUrl -TempRoot $tempRoot
$expectedHash = Get-ExpectedSha256FromText -SumsText $sumsText -ArtifactName $MsiName
if (-not $expectedHash) {
  throw "Could not find SHA-256 entry for $MsiName in SHA256SUMS.txt."
}

$hashTag = $expectedHash.Substring(0, 12)
$partPath = Join-Path $tempRoot "LocalMCP-win-x64-$hashTag.msi.part"
$msiPath = Join-Path $tempRoot "LocalMCP-win-x64-$hashTag.msi"

Write-Host "[LocalMCP] [2/4] Downloading & verifying package..."
Download-VerifiedArtifact -Url $MsiUrl -DestPath $msiPath -ExpectedHash $expectedHash -Label $MsiName

Stop-InstalledLocalMcpProcesses $installPrefixes

Write-Host "[LocalMCP] [3/4] Installing LocalMCP ($($installSw.Elapsed.TotalSeconds.ToString('F1'))s elapsed)..."
$msiExitCode = -1
for ($msiAttempt = 1; $msiAttempt -le 3; $msiAttempt++) {
  $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', $msiPath, 'REINSTALLMODE=amus', '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden
  $msiExitCode = if ($proc) { [int]$proc.ExitCode } else { -1 }
  if ($msiExitCode -eq 0 -or $msiExitCode -eq 3010) { break }
  if ($msiExitCode -eq 1618 -and $msiAttempt -lt 3) {
    Write-Warning "[LocalMCP] Windows Installer busy (1618); retrying in 4s (attempt $msiAttempt/3)..."
    Start-Sleep -Seconds 4
    continue
  }
  break
}

if ($msiExitCode -ne 0 -and $msiExitCode -ne 3010) {
  $zipExpectedHash = Get-ExpectedSha256FromText -SumsText $sumsText -ArtifactName $ZipFallbackName
  if (-not $zipExpectedHash) {
    throw "msiexec installation failed with exit code $msiExitCode."
  }
  Write-Warning "[LocalMCP] msiexec exited with code $msiExitCode; falling back to portable ZIP atomically..."
  $zipHashTag = $zipExpectedHash.Substring(0, 12)
  $zipDest = Join-Path $tempRoot "LocalMCP-win-x64-portable-$zipHashTag.zip"
  $zipStage = Join-Path (Split-Path -Parent $canonicalDir) (".LocalMCP-install-stage-" + [Guid]::NewGuid().ToString('N'))
  try {
    Download-VerifiedArtifact -Url $ZipFallbackUrl -DestPath $zipDest -ExpectedHash $zipExpectedHash -Label $ZipFallbackName
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    New-Item -ItemType Directory -Force -Path $zipStage | Out-Null
    $zip = [System.IO.Compression.ZipFile]::OpenRead($zipDest)
    try {
      foreach ($entry in $zip.Entries) {
        $rn = [string]$entry.FullName
        if ($rn.Contains('..') -or $rn.StartsWith('/') -or $rn.StartsWith('\') -or ($rn -match '^[A-Za-z]:')) {
          throw "Unsafe path detected inside archive: $rn"
        }
      }
    } finally { $zip.Dispose() }
    $tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue
    $tarDone = $false
    if ($tarCmd) {
      & $tarCmd.Source -xf $zipDest -C $zipStage 2>$null
      if ($LASTEXITCODE -eq 0) { $tarDone = $true }
    }
    if (-not $tarDone) {
      [System.IO.Compression.ZipFile]::ExtractToDirectory($zipDest, $zipStage)
    }
    $subExe = Get-ChildItem -LiteralPath $zipStage -Filter 'LocalMCP.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
    $stageRoot = if ($subExe) { $subExe.DirectoryName } else { $zipStage }
    if (-not (Test-Path -LiteralPath (Join-Path $stageRoot 'LocalMCP.exe'))) {
      throw "Invalid fallback archive: missing LocalMCP.exe"
    }
    Remove-Item -LiteralPath (Join-Path $stageRoot 'portable.flag') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $stageRoot 'data') -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $canonicalDir) | Out-Null
    $lkgFallback = Join-Path (Split-Path -Parent $canonicalDir) 'LocalMCP.lkg'
    Remove-Item -LiteralPath $lkgFallback -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $canonicalDir) {
      [System.IO.Directory]::Move($canonicalDir, $lkgFallback)
    }
    try {
      [System.IO.Directory]::Move($stageRoot, $canonicalDir)
      Remove-Item -LiteralPath $lkgFallback -Recurse -Force -ErrorAction SilentlyContinue
    } catch {
      if (Test-Path -LiteralPath $lkgFallback) { [System.IO.Directory]::Move($lkgFallback, $canonicalDir) }
      throw
    }
  } finally {
    Remove-Item -LiteralPath $zipStage -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $zipDest -Force -ErrorAction SilentlyContinue
  }
}

$canonVer = Get-AppPkgVer $canonicalDir
$lowerVer = Get-AppPkgVer $legacyLowerDir
$installDir = if ((Test-Path -LiteralPath (Join-Path $canonicalDir 'LocalMCP.exe')) -and ($canonVer -ge $lowerVer)) {
  $canonicalDir
} elseif (Test-Path -LiteralPath (Join-Path $legacyLowerDir 'LocalMCP.exe')) {
  $legacyLowerDir
} else {
  $canonicalDir
}

foreach ($candDir in @($canonicalDir, $legacyLowerDir)) {
  if (Test-Path -LiteralPath $candDir) {
    Get-ChildItem -LiteralPath $candDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    $normDir = $candDir.TrimEnd('\').ToLowerInvariant()
    Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {
      $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
      if ($props -and $props.WindowsInstaller -ne 1) {
        $loc = ([string]$props.InstallLocation).Trim().Trim('"').TrimEnd('\').ToLowerInvariant()
        $uninst = ([string]$props.UninstallString).Trim()
        $isMsi = $uninst -match '(?i)msiexec'
        if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {
          Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
}

$targetExe = Join-Path $installDir 'LocalMCP.exe'
if (Test-Path -LiteralPath $targetExe) {
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $hadDeadPubDesk = $false
    $hadLegacyUserDesk = $false
    foreach ($pubLnk in @('C:\Users\Public\Desktop\LocalMCP.lnk', 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs\LocalMCP.lnk', 'C:\Users\Public\Desktop\本地智控.lnk', 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs\本地智控.lnk')) {
      if (Test-Path -LiteralPath $pubLnk) {
        $psc = $wsh.CreateShortcut($pubLnk)
        $ptp = [string]$psc.TargetPath
        $isLegacyPub = $pubLnk -like '*本地智控.lnk'
        if ($isLegacyPub -or -not $ptp -or -not (Test-Path -LiteralPath $ptp) -or ($ptp -ne $targetExe)) {
          if ($pubLnk -like '*Desktop*') { $hadDeadPubDesk = $true }
          Remove-Item -LiteralPath $pubLnk -Force -ErrorAction SilentlyContinue
        }
      }
    }
    foreach ($legUsr in @((Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'))) {
      if (Test-Path -LiteralPath $legUsr) {
        if ($legUsr -like '*Desktop*') { $hadLegacyUserDesk = $true }
        Remove-Item -LiteralPath $legUsr -Force -ErrorAction SilentlyContinue
      }
    }
    $smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'LocalMCP.lnk'
    $smSc = if (Test-Path -LiteralPath $smLnk) { $wsh.CreateShortcut($smLnk) } else { $null }
    if (-not $smSc -or -not $smSc.TargetPath -or -not (Test-Path -LiteralPath $smSc.TargetPath) -or ($smSc.TargetPath -ne $targetExe)) {
      if (Test-Path -LiteralPath $smLnk) { Remove-Item -LiteralPath $smLnk -Force -ErrorAction SilentlyContinue }
      $nsc = $wsh.CreateShortcut($smLnk)
      $nsc.TargetPath = $targetExe
      $nsc.WorkingDirectory = $installDir
      $nsc.IconLocation = "$targetExe,0"
      $nsc.Save()
    }
    $dkLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'LocalMCP.lnk'
    $dkExists = Test-Path -LiteralPath $dkLnk
    $dkTp = if ($dkExists) { [string]($wsh.CreateShortcut($dkLnk).TargetPath) } else { '' }
    if (($dkExists -and (-not $dkTp -or -not (Test-Path -LiteralPath $dkTp) -or ($dkTp -ne $targetExe))) -or (-not $dkExists -and ($hadDeadPubDesk -or $hadLegacyUserDesk))) {
      if ($dkExists) { Remove-Item -LiteralPath $dkLnk -Force -ErrorAction SilentlyContinue }
      $dsc = $wsh.CreateShortcut($dkLnk)
      $dsc.TargetPath = $targetExe
      $dsc.WorkingDirectory = $installDir
      $dsc.IconLocation = "$targetExe,0"
      $dsc.Save()
    }
  } catch {}
}
if (($installDir -eq $canonicalDir) -and (Test-Path -LiteralPath $legacyLowerDir) -and (Test-Path -LiteralPath (Join-Path $legacyLowerDir 'LocalMCP.exe')) -and ($canonVer -ge $lowerVer)) {
  try {
    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyLowerDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
  } catch {
    Get-ChildItem -LiteralPath $legacyLowerDir -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
      $_.Attributes -band [IO.FileAttributes]::ReparsePoint
    } | ForEach-Object {
      try {
        if ($_.Attributes -band [IO.FileAttributes]::Directory) { [System.IO.Directory]::Delete($_.FullName, $false) }
        else { [System.IO.File]::Delete($_.FullName) }
      } catch {}
    }
    Remove-Item -LiteralPath $legacyLowerDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue

if (Test-Path -LiteralPath $targetExe) {
  Write-Host "[LocalMCP] [4/4] Verifying health & launching..."
  if (-not (Invoke-SmokeTestExe $targetExe $tempRoot)) {
    Write-Warning "[LocalMCP] Post-install smoke verification timed out or failed; launching directly..."
  }
  Start-Process -FilePath $targetExe
  Write-Host "[LocalMCP] Installed successfully in $($installSw.Elapsed.TotalSeconds.ToString('F1'))s: $targetExe"
} else {
  Write-Host "[LocalMCP] Installation finished."
}
