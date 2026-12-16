param(
  [Parameter(Mandatory = $true)][string]$BaseMsi,
  [Parameter(Mandatory = $true)][string]$TransformsSpec
)

$ErrorActionPreference = "Stop"

# TransformsSpec format: "2052=C:\path\zh.msi;1041=C:\path\ja.msi"
$basePath = (Resolve-Path $BaseMsi).Path
$installer = New-Object -ComObject WindowsInstaller.Installer

$langs = New-Object System.Collections.Generic.List[string]
$langs.Add("1033")

$entries = $TransformsSpec.Split(";", [System.StringSplitOptions]::RemoveEmptyEntries)
$tempDir = Join-Path ([System.IO.Path]::GetDirectoryName($basePath)) "_mst_stage"
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

try {
  $mstItems = @()
  foreach ($entry in $entries) {
    $parts = $entry.Split("=", 2)
    if ($parts.Length -ne 2) { continue }
    $lcid = $parts[0].Trim()
    $locMsi = (Resolve-Path $parts[1].Trim()).Path
    $mstPath = Join-Path $tempDir "$lcid.mst"
    if (Test-Path $mstPath) { Remove-Item $mstPath -Force }

    # Open base (read-only = 0) and localized (read-only = 0) to generate transform
    $baseDbRo = $installer.OpenDatabase($basePath, 0)
    $locDbRo = $installer.OpenDatabase($locMsi, 0)
    try {
      $null = $locDbRo.GenerateTransform($baseDbRo, $mstPath)
      $locDbRo.CreateTransformSummaryInfo($baseDbRo, $mstPath, 0, 0)
    } finally {
      [System.Runtime.Interopservices.Marshal]::ReleaseComObject($locDbRo) | Out-Null
      [System.Runtime.Interopservices.Marshal]::ReleaseComObject($baseDbRo) | Out-Null
    }
    $mstItems += [PSCustomObject]@{ Lcid = $lcid; Path = $mstPath }
    if (-not $langs.Contains($lcid)) { $langs.Add($lcid) }
  }

  # Embed each .mst into _Storages and update SummaryInfo Template (PID_TEMPLATE = 7)
  $baseDbRw = $installer.OpenDatabase($basePath, 1)
  try {
    foreach ($item in $mstItems) {
      $view = $baseDbRw.OpenView('SELECT `Name`, `Data` FROM `_Storages`')
      try {
        $view.Execute()
        $rec = $installer.CreateRecord(2)
        $rec.StringData(1) = $item.Lcid
        $rec.SetStream(2, $item.Path)
        $view.Modify(7, $rec) # msiViewModifyAssign = 7
        [System.Runtime.Interopservices.Marshal]::ReleaseComObject($rec) | Out-Null
      } finally {
        $view.Close()
        [System.Runtime.Interopservices.Marshal]::ReleaseComObject($view) | Out-Null
      }
    }

    $sum = $baseDbRw.SummaryInformation(20)
    try {
      $currentTemplate = [string]$sum.Property(7)
      $arch = "x64"
      if ($currentTemplate -match "^([^;]+);") {
        $arch = $Matches[1]
      }
      $sum.Property(7) = "$arch;$($langs -join ',')"
      $sum.Persist()
    } finally {
      [System.Runtime.Interopservices.Marshal]::ReleaseComObject($sum) | Out-Null
    }

    $baseDbRw.Commit()
  } finally {
    [System.Runtime.Interopservices.Marshal]::ReleaseComObject($baseDbRw) | Out-Null
  }

  Write-Host "[msi-l10n] Embedded transforms ($($langs -join ',')) into $basePath"
} finally {
  [System.Runtime.Interopservices.Marshal]::ReleaseComObject($installer) | Out-Null
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  Remove-Item $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}
