$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = 'dlaq/local-mcp'
$ReleaseBase = "https://github.com/$Repo/releases/latest/download"
$MsiName = 'LocalMCP-win-x64.msi'
$MsiUrl = "$ReleaseBase/$MsiName"
$SumsUrl = "$ReleaseBase/SHA256SUMS.txt"

Write-Host "[LocalMCP] Fetching release checksums..."
$sumsText = (Invoke-WebRequest -Uri $SumsUrl -UseBasicParsing -TimeoutSec 20).Content
$expectedHash = ''
foreach ($line in ($sumsText -split "`r?`n")) {
  $trimmed = $line.Trim()
  if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
    if ($Matches[2].Trim() -ieq $MsiName) {
      $expectedHash = $Matches[1].ToLowerInvariant()
      break
    }
  }
}
if (-not $expectedHash) {
  throw "Could not find SHA-256 entry for $MsiName in SHA256SUMS.txt."
}

$hashTag = $expectedHash.Substring(0, 12)
$partPath = Join-Path $env:TEMP "LocalMCP-win-x64-$hashTag.msi.part"
$msiPath = Join-Path $env:TEMP "LocalMCP-win-x64-$hashTag.msi"

function Download-WithResume {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$Destination
  )

  $curlExe = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
  if ($curlExe) {
    & $curlExe.Source -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 --output $Destination $Url
    if ($LASTEXITCODE -eq 0) { return }
    Write-Warning "[LocalMCP] curl.exe exited with code $LASTEXITCODE, retrying with HttpWebRequest..."
  }

  $maxAttempts = 5
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    $offset = if (Test-Path -LiteralPath $Destination) { (Get-Item -LiteralPath $Destination).Length } else { 0 }
    try {
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.UserAgent = 'LocalMCP-Installer/1.0'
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
      if ($attempt -ge $maxAttempts) { throw }
      Start-Sleep -Seconds ([Math]::Min(8, $attempt * 2))
    }
  }
}

$needDownload = $true
if (Test-Path -LiteralPath $msiPath) {
  $existingHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($existingHash -eq $expectedHash) {
    $needDownload = $false
  } else {
    Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
  }
}

if ($needDownload) {
  Write-Host "[LocalMCP] Downloading $MsiName (resume enabled)..."
  Download-WithResume -Url $MsiUrl -Destination $partPath
  Move-Item -LiteralPath $partPath -Destination $msiPath -Force
}

Write-Host "[LocalMCP] Verifying SHA-256..."
$actualHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $expectedHash) {
  Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
  throw "SHA-256 verification failed. Expected $expectedHash, got $actualHash."
}

$running = Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue
if ($running) {
  Write-Host "[LocalMCP] Closing running LocalMCP instance..."
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 250
  }
}

Write-Host "[LocalMCP] Installing silently via msiexec..."
$proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', $msiPath, '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden
if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
  throw "msiexec installation failed with exit code $($proc.ExitCode)."
}

$msiDir = Join-Path $env:LOCALAPPDATA 'Programs\local-mcp'
$legacyNsisDir = Join-Path $env:LOCALAPPDATA 'Programs\LocalMCP'
$installDir = if (Test-Path -LiteralPath (Join-Path $msiDir 'LocalMCP.exe')) { $msiDir } else { $legacyNsisDir }

foreach ($candDir in @($installDir, $legacyNsisDir)) {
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
if ($installDir -eq $msiDir -and (Test-Path -LiteralPath $legacyNsisDir)) {
  try {
    $wsh = New-Object -ComObject WScript.Shell
    foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'))) {
      if (Test-Path -LiteralPath $lnk) {
        $sc = $wsh.CreateShortcut($lnk)
        if ($sc.TargetPath -match 'Programs\\LocalMCP\\LocalMCP\.exe$') {
          $sc.TargetPath = $targetExe
          $sc.WorkingDirectory = $msiDir
          $sc.Save()
        }
      }
    }
  } catch {}
  try {
    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyNsisDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
  } catch {
    Remove-Item -LiteralPath $legacyNsisDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue

if (Test-Path -LiteralPath $targetExe) {
  Write-Host "[LocalMCP] Launching LocalMCP..."
  Start-Process -FilePath $targetExe
  Write-Host "[LocalMCP] Installed successfully: $targetExe"
} else {
  Write-Host "[LocalMCP] Installation finished."
}
