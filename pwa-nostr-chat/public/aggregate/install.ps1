# Agnostr Aggregate Host Installer (Windows PowerShell)
# Installs the peer-to-peer E2EE remote desktop daemon (`aggregate-host.exe`),
# configures your owner Nostr pubkey + persistent host keypair, and registers logon startup.

[CmdletBinding()]
param(
  [Alias("owner")]
  [string]$Owner = $env:AGGREGATE_OWNER,

  [Alias("pair-token")]
  [string]$PairToken = $env:AGGREGATE_PAIR_TOKEN,

  [Alias("name")]
  [string]$Name = $env:AGGREGATE_NAME,

  [Alias("relay")]
  [string[]]$Relay = @()
)

$ErrorActionPreference = "Stop"

$Repo = "hinsley/Agnostr"
$BinName = "aggregate-host.exe"
$Target = "x86_64-pc-windows-msvc"
$AssetUrl = "https://github.com/$Repo/releases/latest/download/aggregate-host-$Target.zip"
$InstallDir = Join-Path $env:LOCALAPPDATA "Agnostr\Aggregate"

if ($Relay.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($env:AGGREGATE_RELAYS)) {
  $Relay = $env:AGGREGATE_RELAYS -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" }
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$InstalledBin = $null

Write-Host "==> Installing $BinName for $Target..." -ForegroundColor Cyan

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("aggregate-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
  $ZipPath = Join-Path $TempDir "aggregate-host.zip"
  try {
    Invoke-WebRequest -Uri $AssetUrl -OutFile $ZipPath -UseBasicParsing -ErrorAction Stop
    Write-Host "==> Downloaded prebuilt release archive." -ForegroundColor Green
    Expand-Archive -Path $ZipPath -DestinationPath $TempDir -Force
    $Found = Get-ChildItem -Path $TempDir -Recurse -Filter $BinName | Select-Object -First 1
    if ($Found) {
      $Dest = Join-Path $InstallDir $BinName
      Copy-Item -Path $Found.FullName -Destination $Dest -Force
      $InstalledBin = $Dest
    }
  } catch {
    Write-Host "==> Prebuilt binary not yet published for $Target; falling back to Cargo source build..." -ForegroundColor Yellow
  }

  if (-not $InstalledBin) {
    $CargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $CargoCmd) {
      Write-Error @"
Rust / Cargo is required to build aggregate-host from source.
Install Rust from https://rustup.rs (winget install Rustlang.Rustup), restart PowerShell, and re-run this script.
"@
      exit 1
    }
    & cargo install --git "https://github.com/$Repo" --locked aggregate-host
    if ($LASTEXITCODE -ne 0) {
      throw "cargo install failed with exit code $LASTEXITCODE"
    }
    $CargoBin = Join-Path $env:USERPROFILE ".cargo\bin\$BinName"
    if (Test-Path $CargoBin) {
      $InstalledBin = $CargoBin
    } else {
      $Cmd = Get-Command aggregate-host -ErrorAction SilentlyContinue
      if ($Cmd) { $InstalledBin = $Cmd.Source }
    }
  }
} finally {
  Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}

if (-not $InstalledBin) {
  throw "Unable to locate installed aggregate-host binary."
}

Write-Host "==> Installed binary at: $InstalledBin" -ForegroundColor Green

if (-not [string]::IsNullOrWhiteSpace($Owner)) {
  $SetupArgs = @("setup", "--owner", $Owner)
  if (-not [string]::IsNullOrWhiteSpace($Name)) {
    $SetupArgs += @("--name", $Name)
  }
  if (-not [string]::IsNullOrWhiteSpace($PairToken)) {
    $SetupArgs += @("--pair-token", $PairToken)
  }
  foreach ($r in $Relay) {
    if (-not [string]::IsNullOrWhiteSpace($r)) {
      $SetupArgs += @("--relay", $r.Trim())
    }
  }

  Write-Host "==> Configuring Aggregate host..." -ForegroundColor Cyan
  & $InstalledBin @SetupArgs
  if ($LASTEXITCODE -ne 0) {
    throw "aggregate-host setup failed."
  }

  Write-Host "==> Registering background logon task..." -ForegroundColor Cyan
  & $InstalledBin install-service
} else {
  Write-Host ""
  Write-Host "Installation complete! Finish setup by running:" -ForegroundColor Green
  Write-Host "  `"$InstalledBin`" setup --owner <your-npub>"
  Write-Host "  `"$InstalledBin`" install-service"
}

Write-Host ""
Write-Host "Next steps on Windows:" -ForegroundColor Cyan
Write-Host "  - Allow aggregate-host through Windows Defender Firewall if prompted for peer-to-peer WebRTC."
Write-Host "  - Return to the Aggregate tab in Agnostr - your computer will appear online automatically."
