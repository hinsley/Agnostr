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
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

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
  $DownloadError = $null
  try {
    $PrevProgressPreference = $ProgressPreference
    try {
      $ProgressPreference = "SilentlyContinue"
      Invoke-WebRequest -Uri $AssetUrl -OutFile $ZipPath -UseBasicParsing -ErrorAction Stop
      Write-Host "==> Downloaded prebuilt release archive." -ForegroundColor Green
      Expand-Archive -Path $ZipPath -DestinationPath $TempDir -Force
    } finally {
      $ProgressPreference = $PrevProgressPreference
    }
    $Found = Get-ChildItem -Path $TempDir -Recurse -Filter $BinName | Select-Object -First 1
    if (-not $Found) {
      throw "Downloaded release archive did not contain $BinName."
    }
    $Dest = Join-Path $InstallDir $BinName
    Stop-Process -Name "aggregate-host" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 350
    Copy-Item -Path $Found.FullName -Destination $Dest -Force
    $InstalledBin = $Dest
  } catch {
    $DownloadError = $_.Exception.Message
  }

  if (-not $InstalledBin) {
    $CargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $CargoCmd) {
      Write-Host ""
      Write-Host "Could not download the prebuilt Agnostr Aggregate Host for Windows." -ForegroundColor Red
      if ($DownloadError) {
        Write-Host "  Reason: $DownloadError" -ForegroundColor Yellow
      }
      Write-Host "  URL:    $AssetUrl" -ForegroundColor DarkGray
      Write-Host ""
      Write-Host "Please check your internet connection, firewall, or proxy settings and try again." -ForegroundColor White
      Write-Host "You can also download the latest Windows release manually from:" -ForegroundColor White
      Write-Host "  https://github.com/$Repo/releases/latest" -ForegroundColor Cyan
      throw "Failed to download prebuilt $BinName."
    }
    Write-Host "==> Prebuilt download unavailable ($DownloadError); falling back to Cargo source build..." -ForegroundColor Yellow
    Stop-Process -Name "aggregate-host" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 350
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

$NormalizedInstallDir = $InstallDir.TrimEnd('\')
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$UserPathEntries = @()
if (-not [string]::IsNullOrWhiteSpace($UserPath)) {
  $UserPathEntries = @($UserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}
$InUserPath = $false
foreach ($Entry in $UserPathEntries) {
  if ($Entry.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    $InUserPath = $true
    break
  }
}
if (-not $InUserPath) {
  $NewUserPath = if ($UserPathEntries.Count -gt 0) {
    ($UserPathEntries + $InstallDir) -join ';'
  } else {
    $InstallDir
  }
  [Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
}

$SessionPathEntries = @()
if (-not [string]::IsNullOrWhiteSpace($env:PATH)) {
  $SessionPathEntries = @($env:PATH -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}
$InSessionPath = $false
foreach ($Entry in $SessionPathEntries) {
  if ($Entry.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    $InSessionPath = $true
    break
  }
}
if (-not $InSessionPath) {
  $env:PATH = if ($SessionPathEntries.Count -gt 0) {
    "$InstallDir;$env:PATH"
  } else {
    $InstallDir
  }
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

  Write-Host "==> Registering background login startup..." -ForegroundColor Cyan
  & $InstalledBin install-service
  if ($LASTEXITCODE -ne 0) {
    throw "aggregate-host install-service failed with exit code $LASTEXITCODE"
  }
} else {
  $ExistingConfig = if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
    Join-Path $env:APPDATA "agnostr\aggregate-host\config.toml"
  } else {
    $null
  }
  if ($ExistingConfig -and (Test-Path $ExistingConfig)) {
    Write-Host "==> Existing config detected; updating and restarting background service..." -ForegroundColor Cyan
    & $InstalledBin install-service
    if ($LASTEXITCODE -ne 0) {
      throw "aggregate-host install-service failed with exit code $LASTEXITCODE"
    }
  } else {
    Write-Host ""
    Write-Host "Installation complete! Finish setup by running:" -ForegroundColor Green
    Write-Host "  aggregate-host setup --owner <your-npub>"
    Write-Host "  aggregate-host install-service"
  }
}

Write-Host ""
Write-Host "Next steps on Windows:" -ForegroundColor Cyan
Write-Host "  - Allow aggregate-host through Windows Defender Firewall if prompted for peer-to-peer WebRTC."
Write-Host "  - Return to the Aggregate tab in Agnostr - your computer will appear online automatically."
