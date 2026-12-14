param(
  [Parameter(Mandatory = $true)][string]$OutFile
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$ManifestPath = Join-Path $Root 'packaging\windows-files.json'
if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) { throw "missing manifest: $ManifestPath" }
$Manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

# mc.exe is built from source and not committed; build it before packaging.
$DriverExe = Join-Path $Root 'pc-driver\mc.exe'
$DriverBuild = Join-Path $Root 'pc-driver\build.cmd'
if (-not (Test-Path -LiteralPath $DriverExe -PathType Leaf)) {
  if (-not (Test-Path -LiteralPath $DriverBuild -PathType Leaf)) { throw "missing pc-driver/build.cmd" }
  & cmd.exe /c "`"$DriverBuild`""
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DriverExe -PathType Leaf)) { throw 'failed to build pc-driver/mc.exe' }
}

$Sources = @{}
if ($Manifest.sources) {
  $Manifest.sources.PSObject.Properties | ForEach-Object { $Sources[$_.Name] = [string]$_.Value }
}

$StageParent = Join-Path ([IO.Path]::GetTempPath()) ('lan-music-package-' + [guid]::NewGuid().ToString('N'))
$Stage = Join-Path $StageParent $Manifest.entry
New-Item -ItemType Directory -Force -Path $Stage | Out-Null
try {
  foreach ($rel in $Manifest.files) {
    $sourceRel = if ($Sources.ContainsKey([string]$rel)) { $Sources[[string]$rel] } else { [string]$rel }
    $src = Join-Path $Root $sourceRel
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "missing source: $sourceRel" }
    $dst = Join-Path $Stage ([string]$rel)
    $parent = Split-Path -Parent $dst
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst
  }

  & node (Join-Path $Root 'tools\check-windows-package.js') $Stage
  if ($LASTEXITCODE -ne 0) { throw 'package check failed' }

  $outFull = [IO.Path]::GetFullPath($OutFile)
  $outParent = Split-Path -Parent $outFull
  New-Item -ItemType Directory -Force -Path $outParent | Out-Null
  if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Force }
  Compress-Archive -Path $Stage -DestinationPath $outFull -CompressionLevel Optimal
  Write-Output $outFull
}
finally {
  if (Test-Path -LiteralPath $StageParent) { Remove-Item -LiteralPath $StageParent -Recurse -Force }
}
