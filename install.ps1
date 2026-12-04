#Requires -Version 5.1
<#
.SYNOPSIS
  tadb Windows installer (downloads prebuilt tadb.exe from GitHub Releases; zero Bun/Git required).

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Version v0.1.0 -InstallDir "$env:LOCALAPPDATA\tadb\bin"
  .\install.ps1 -Uninstall
#>

[CmdletBinding()]
param(
  [string]$Repo = $(if ($env:TADB_REPO) { $env:TADB_REPO } else { "pumachen/tadb" }),
  [string]$Version = $(if ($env:TADB_VERSION) { $env:TADB_VERSION } else { "latest" }),
  [string]$Ref = $(if ($env:TADB_REF) { $env:TADB_REF } else { "main" }),
  [string]$InstallDir = $(if ($env:TADB_INSTALL_DIR) { $env:TADB_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "tadb\bin" }),
  [switch]$FromSource,
  [switch]$NoPlugin,
  [switch]$LinkPlugin,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Write-Info($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "[OK] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "[!] $msg" -ForegroundColor Yellow }

function Find-Tern {
  $cmd = Get-Command tern -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidate = Join-Path $env:LOCALAPPDATA "Programs\Tern\tern.exe"
  if (Test-Path $candidate) { return $candidate }
  return $null
}

function Add-ToUserPath([string]$Dir) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @()
  if ($current) {
    $entries = $current.Split(";") | Where-Object { $_ -and $_.Trim() -ne "" }
  }
  $exists = $entries | Where-Object { $_.TrimEnd("\") -ieq $Dir.TrimEnd("\") }
  if (-not $exists) {
    $newPath = ($entries + $Dir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    $env:Path = "$Dir;$env:Path"
    Write-Ok "Added $Dir to User PATH (restart terminal to take effect in existing shells)"
  }
}

function Install-TernPlugin([string]$PluginDir, [bool]$IsLocal) {
  if ($NoPlugin -or $env:TADB_SKIP_PLUGIN -eq "1" -or -not (Test-Path $PluginDir)) {
    return
  }
  $ternBin = Find-Tern
  if (-not $ternBin) {
    Write-Warn "Tern CLI not found; skipped host plugin installation."
    return
  }
  if ($LinkPlugin -and $IsLocal) {
    Write-Info "Linking Tern host plugin from $PluginDir..."
    & $ternBin plugin link $PluginDir
    if ($LASTEXITCODE -eq 0) {
      Write-Ok "Linked Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
    } else {
      Write-Warn "Failed to link Tern plugin."
    }
  } else {
    Write-Info "Installing Tern host plugin..."
    & $ternBin plugin install $PluginDir --force
    if ($LASTEXITCODE -eq 0) {
      Write-Ok "Installed Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
    } else {
      Write-Warn "Failed to install Tern plugin."
    }
  }
}

function Verify-Sha256([string]$FilePath, [string]$ChecksumsPath) {
  $fileName = Split-Path -Leaf $FilePath
  $line = Get-Content $ChecksumsPath | Where-Object { $_ -match "\s+\*?$([regex]::Escape($fileName))$" } | Select-Object -First 1
  if (-not $line) {
    Write-Warn "No checksum entry found for $fileName; skipping verification."
    return
  }
  $expected = ($line.Trim() -split "\s+")[0].ToLowerInvariant()
  $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($expected -ne $actual) {
    throw "SHA-256 mismatch for $fileName (expected $expected, got $actual)"
  }
  Write-Ok "Verified SHA-256 checksum for $fileName"
}

if ($Uninstall) {
  $target = Join-Path $InstallDir "tadb.exe"
  if (Test-Path $target) {
    Remove-Item -Force $target
    Write-Ok "Removed $target"
  } else {
    Write-Warn "No binary found at $target"
  }
  if (-not $NoPlugin -and $env:TADB_SKIP_PLUGIN -ne "1") {
    $ternBin = Find-Tern
    if ($ternBin) {
      & $ternBin plugin unlink tadb 2>$null
      & $ternBin plugin remove tadb 2>$null
      Write-Ok "Removed Tern plugin (tadb)"
    }
  }
  exit 0
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("tadb-install-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

try {
  $localSrc = $null
  if ($PSScriptRoot) {
    if ((Test-Path (Join-Path $PSScriptRoot "package.json")) -and (Test-Path (Join-Path $PSScriptRoot "src\index.ts"))) {
      $localSrc = $PSScriptRoot
    }
  }

  $installedPrebuilt = $false

  if (-not $FromSource -and -not $localSrc) {
    $asset = "tadb-windows-x64.zip"
    if ($Version -eq "latest") {
      $baseUrl = "https://github.com/$Repo/releases/latest/download"
    } else {
      $baseUrl = "https://github.com/$Repo/releases/download/$Version"
    }

    $zipPath = Join-Path $tmpDir $asset
    $sumPath = Join-Path $tmpDir "checksums.txt"

    Write-Info "Downloading prebuilt $asset ($Version)..."
    try {
      Invoke-WebRequest -Uri "$baseUrl/$asset" -OutFile $zipPath -UseBasicParsing
      try {
        Invoke-WebRequest -Uri "$baseUrl/checksums.txt" -OutFile $sumPath -UseBasicParsing
        Verify-Sha256 -FilePath $zipPath -ChecksumsPath $sumPath
      } catch {
        Write-Warn "checksums.txt not available; skipping SHA-256 verification."
      }

      $extractDir = Join-Path $tmpDir "extract"
      Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

      New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
      Copy-Item -Force (Join-Path $extractDir "tadb.exe") (Join-Path $InstallDir "tadb.exe")
      Write-Ok "Installed prebuilt tadb.exe to $(Join-Path $InstallDir 'tadb.exe') (no Bun required)"

      Install-TernPlugin -PluginDir (Join-Path $extractDir "tern-plugin") -IsLocal $false
      $installedPrebuilt = $true
    } catch {
      Write-Warn "Prebuilt release download failed ($($_.Exception.Message)); falling back to building from source..."
    }
  }

  if (-not $installedPrebuilt) {
    $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
    if (-not $bunCmd) {
      throw "Prebuilt binary unavailable and Bun is not installed. Install Bun (https://bun.sh) or publish a GitHub Release tag first."
    }
    Write-Ok "Using bun $(& $bunCmd.Source --version)"

    $srcDir = $localSrc
    $isLocal = $true
    if (-not $srcDir) {
      $isLocal = $false
      $gitCmd = Get-Command git -ErrorAction SilentlyContinue
      if (-not $gitCmd) {
        throw "git is required to build from source."
      }
      $srcDir = Join-Path $tmpDir "tadb"
      Write-Info "Cloning https://github.com/$Repo.git ($Ref)..."
      & $gitCmd.Source clone --depth 1 --branch $Ref "https://github.com/$Repo.git" $srcDir
      if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
    }

    Push-Location $srcDir
    try {
      Write-Info "Installing dependencies..."
      & $bunCmd.Source install --frozen-lockfile 2>$null
      if ($LASTEXITCODE -ne 0) {
        & $bunCmd.Source install
        if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
      }

      Write-Info "Building standalone tadb.exe..."
      New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
      $outExe = Join-Path $InstallDir "tadb.exe"
      & $bunCmd.Source build src/index.ts --compile --minify --outfile $outExe
      if ($LASTEXITCODE -ne 0) { throw "bun build failed" }
      Write-Ok "Installed tadb.exe to $outExe"
    } finally {
      Pop-Location
    }

    Install-TernPlugin -PluginDir (Join-Path $srcDir "tern-plugin") -IsLocal $isLocal
  }

  Add-ToUserPath -Dir $InstallDir

  if (-not (Get-Command adb -ErrorAction SilentlyContinue)) {
    Write-Warn "adb not found in PATH. Install Android Platform Tools (e.g. winget install Google.PlatformTools)."
  }

  Write-Host ""
  Write-Ok "tadb installation complete! Run 'tadb' inside Tern (or 'tadb devices' in PowerShell)."
} finally {
  if (Test-Path $tmpDir) {
    Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
  }
}
