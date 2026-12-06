<#
  Release a new BINUSMaya Widget version: bump the version in 5 files, build the installer, zip the extensions,
  and collect everything in dist\<version>\ (ready to share).

  Usage (from the project folder):
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.1.1
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1               # keep the current version
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -SkipBuild    # skip the installer build (fast)
#>
param([string]$Version, [switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent

# Files holding the version number, and the pattern of their version line (only the first match is replaced).
$targets = @(
  @{ Path = 'app\src-tauri\tauri.conf.json'; Pattern = '("version"\s*:\s*")[^"]+(")' },
  @{ Path = 'app\package.json';              Pattern = '("version"\s*:\s*")[^"]+(")' },
  @{ Path = 'app\src-tauri\Cargo.toml';      Pattern = '(?m)(^version\s*=\s*")[^"]+(")' },
  @{ Path = 'extension\manifest.json';         Pattern = '("version"\s*:\s*")[^"]+(")' },
  @{ Path = 'extension\manifest.firefox.json'; Pattern = '("version"\s*:\s*")[^"]+(")' }
)

function Get-Ver($t) {
  $text = [IO.File]::ReadAllText((Join-Path $root $t.Path))
  $m = [regex]::Match($text, $t.Pattern.Replace('[^"]+', '([^"]+)'))
  if (-not $m.Success) { throw "No version found in $($t.Path)" }
  $m.Groups[2].Value
}

if ($Version) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must look like X.Y.Z, e.g. 0.1.1" }
  foreach ($t in $targets) {
    $file = Join-Path $root $t.Path
    $text = [IO.File]::ReadAllText($file)
    $new = ([regex]$t.Pattern).Replace($text, "`${1}$Version`${2}", 1)
    [IO.File]::WriteAllText($file, $new)   # UTF-8 without BOM, line endings preserved
  }
  Write-Host "Version set to $Version"
}

# Make sure all five files agree on the version (prevents half-done releases).
$vers = $targets | ForEach-Object { Get-Ver $_ } | Select-Object -Unique
if (@($vers).Count -ne 1) { throw "Versions differ between files: $($vers -join ', '). Run with -Version X.Y.Z" }
$ver = @($vers)[0]

$dist = Join-Path $root "dist\$ver"
New-Item -ItemType Directory -Force $dist | Out-Null
# _metadata is Chrome's own cache from loading the unpacked folder; it doesn't belong in the zip.
$extDir = Join-Path $root 'extension'
Compress-Archive -Path (Get-ChildItem $extDir -Exclude '_metadata', 'manifest.firefox.json').FullName -DestinationPath (Join-Path $dist 'extension.zip') -Force
$ffDir = Join-Path $dist 'extension-firefox'
if (Test-Path $ffDir) { Remove-Item $ffDir -Recurse -Force }
New-Item -ItemType Directory -Force $ffDir | Out-Null
Copy-Item (Get-ChildItem $extDir -Exclude '_metadata', 'manifest.json', 'manifest.firefox.json').FullName $ffDir -Recurse -Force
Copy-Item (Join-Path $extDir 'manifest.firefox.json') (Join-Path $ffDir 'manifest.json') -Force
Compress-Archive -Path (Get-ChildItem $ffDir).FullName -DestinationPath (Join-Path $dist 'extension-firefox.zip') -Force
Copy-Item (Join-Path $root 'README.md') $dist -Force
Write-Host "Extensions zipped (Chrome + Firefox)"

if (-not $SkipBuild) {
  if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { $env:Path += ";$env:USERPROFILE\.cargo\bin" }
  Write-Host "Building the installer (takes 2-8 minutes)..."
  Push-Location (Join-Path $root 'app')
  try {
    npm run tauri build
    if ($LASTEXITCODE -ne 0) { throw "Build failed (see the output above)" }
  } finally { Pop-Location }
  $setup = Join-Path $root "app\src-tauri\target\release\bundle\nsis\BINUSMaya Widget_${ver}_x64-setup.exe"
  Copy-Item $setup $dist -Force
}

Write-Host "`nDone: version $ver in $dist"
Get-ChildItem $dist | ForEach-Object { Write-Host ("  {0}  ({1:N0} KB)" -f $_.Name, ($_.Length / 1KB)) }
