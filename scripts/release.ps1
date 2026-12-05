<#
  Rilis versi baru BINUSMaya Widget: naikkan versi di 4 file, build installer, zip extension,
  lalu kumpulkan semuanya di dist\<versi>\ (siap di-share).

  Pakai (dari folder proyek):
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.1.1
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1               # versi tidak diubah
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -SkipBuild    # tanpa build installer (cepat)
#>
param([string]$Version, [switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent

# File yang menyimpan nomor versi, dan pola baris versinya (hanya kemunculan pertama yang diganti).
$targets = @(
  @{ Path = 'app\src-tauri\tauri.conf.json'; Pattern = '("version"\s*:\s*")[^"]+(")' },
  @{ Path = 'app\package.json';              Pattern = '("version"\s*:\s*")[^"]+(")' },
  @{ Path = 'app\src-tauri\Cargo.toml';      Pattern = '(?m)(^version\s*=\s*")[^"]+(")' },
  @{ Path = 'extension\manifest.json';       Pattern = '("version"\s*:\s*")[^"]+(")' }
)

function Get-Ver($t) {
  $text = [IO.File]::ReadAllText((Join-Path $root $t.Path))
  $m = [regex]::Match($text, $t.Pattern.Replace('[^"]+', '([^"]+)'))
  if (-not $m.Success) { throw "Versi tidak ditemukan di $($t.Path)" }
  $m.Groups[2].Value
}

if ($Version) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Format versi harus X.Y.Z, misalnya 0.1.1" }
  foreach ($t in $targets) {
    $file = Join-Path $root $t.Path
    $text = [IO.File]::ReadAllText($file)
    $new = ([regex]$t.Pattern).Replace($text, "`${1}$Version`${2}", 1)
    [IO.File]::WriteAllText($file, $new)   # UTF-8 tanpa BOM, akhir baris dipertahankan
  }
  Write-Host "Versi diubah ke $Version"
}

# Pastikan keempat file berversi sama (mencegah rilis setengah jadi).
$vers = $targets | ForEach-Object { Get-Ver $_ } | Select-Object -Unique
if (@($vers).Count -ne 1) { throw "Versi tidak sama di semua file: $($vers -join ', '). Jalankan dengan -Version X.Y.Z" }
$ver = @($vers)[0]

$dist = Join-Path $root "dist\$ver"
New-Item -ItemType Directory -Force $dist | Out-Null
Compress-Archive -Path (Join-Path $root 'extension\*') -DestinationPath (Join-Path $dist 'extension.zip') -Force
Copy-Item (Join-Path $root 'README.md') $dist -Force
Write-Host "Extension di-zip"

if (-not $SkipBuild) {
  if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { $env:Path += ";$env:USERPROFILE\.cargo\bin" }
  Write-Host "Build installer (bisa 2-8 menit)..."
  Push-Location (Join-Path $root 'app')
  try {
    npm run tauri build
    if ($LASTEXITCODE -ne 0) { throw "Build gagal (lihat pesan di atas)" }
  } finally { Pop-Location }
  $setup = Join-Path $root "app\src-tauri\target\release\bundle\nsis\BINUSMaya Widget_${ver}_x64-setup.exe"
  Copy-Item $setup $dist -Force
}

Write-Host "`nSelesai: versi $ver di $dist"
Get-ChildItem $dist | ForEach-Object { Write-Host ("  {0}  ({1:N0} KB)" -f $_.Name, ($_.Length / 1KB)) }
