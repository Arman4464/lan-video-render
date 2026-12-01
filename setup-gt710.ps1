param(
  [string]$InstallDir = "C:\lan-render",
  [string]$RepoZipUrl = "https://github.com/Arman4464/lan-video-render/archive/refs/heads/main.zip",
  [int]$Port = 8787
)

$ErrorActionPreference = "Stop"

function Refresh-Path {
  $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machinePath;$userPath"
}

function Ensure-WingetPackage($cmdName, $wingetId, $friendlyName) {
  if (Get-Command $cmdName -ErrorAction SilentlyContinue) {
    Write-Host "  [OK] $friendlyName is already installed." -ForegroundColor Green
    return
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "  [!] $friendlyName is missing and winget is not available." -ForegroundColor Red
    Write-Host "      Please install $friendlyName manually, then re-run this script." -ForegroundColor Yellow
    Read-Host "Press Enter to exit"
    exit 1
  }
  Write-Host "  Installing $friendlyName (this may take 1-2 minutes)..." -ForegroundColor Cyan
  winget install -e --id $wingetId --accept-source-agreements --accept-package-agreements --silent
  Refresh-Path
  if (-not (Get-Command $cmdName -ErrorAction SilentlyContinue)) {
    Write-Host "  [!] Installed $friendlyName, but you may need to close and re-open this window." -ForegroundColor Yellow
  } else {
    Write-Host "  [OK] $friendlyName installed!" -ForegroundColor Green
  }
}

Write-Host ""
Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "   LAN Render Server - Easy Setup (GT 710 PC)       " -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan
Write-Host ""

Write-Host "[1/5] Checking Node.js..." -ForegroundColor White
Ensure-WingetPackage "node" "OpenJS.NodeJS.LTS" "Node.js LTS"

Write-Host "[2/5] Checking FFmpeg..." -ForegroundColor White
Ensure-WingetPackage "ffmpeg" "Gyan.FFmpeg" "FFmpeg"

Write-Host "[3/5] Locating LAN Render files..." -ForegroundColor White
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$serverFile = Join-Path $scriptDir "server\server.mjs"

if (Test-Path $serverFile) {
  $TargetDir = $scriptDir
  Write-Host "  [OK] Using project folder: $TargetDir" -ForegroundColor Green
} else {
  $TargetDir = $InstallDir
  if (-not (Test-Path (Join-Path $TargetDir "server\server.mjs"))) {
    if (-not $RepoZipUrl) {
      Write-Host "  [!] server\server.mjs not found here and no -RepoZipUrl provided." -ForegroundColor Red
      exit 1
    }
    Write-Host "  Downloading LAN Render to $TargetDir..." -ForegroundColor Cyan
    $zipPath = Join-Path $env:TEMP "lan-render.zip"
    Invoke-WebRequest -Uri $RepoZipUrl -OutFile $zipPath -UseBasicParsing
    $extractTmp = Join-Path $env:TEMP "lan-render-extract"
    Remove-Item -Recurse -Force $extractTmp -ErrorAction SilentlyContinue
    Expand-Archive -Path $zipPath -DestinationPath $extractTmp -Force
    $inner = Get-ChildItem $extractTmp | Select-Object -First 1
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    Copy-Item -Path (Join-Path $inner.FullName "*") -Destination $TargetDir -Recurse -Force
    Remove-Item -Recurse -Force $zipPath, $extractTmp -ErrorAction SilentlyContinue
  }
  Write-Host "  [OK] Project ready at: $TargetDir" -ForegroundColor Green
}

Write-Host "[4/5] Opening Windows Firewall port $Port for LAN..." -ForegroundColor White
$ruleName = "LAN Render Server ($Port)"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  try {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
    Write-Host "  [OK] Firewall rule added." -ForegroundColor Green
  } catch {
    Write-Host "  [!] Could not add firewall rule automatically (run as Admin if other PC cannot connect)." -ForegroundColor Yellow
  }
} else {
  Write-Host "  [OK] Firewall rule already exists." -ForegroundColor Green
}

Write-Host "[5/5] Creating Desktop shortcut..." -ForegroundColor White
try {
  $desktop = [Environment]::GetFolderPath("Desktop")
  $shortcutPath = Join-Path $desktop "Start LAN Render Server.lnk"
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($shortcutPath)
  $sc.TargetPath = Join-Path $TargetDir "start-server.bat"
  $sc.WorkingDirectory = $TargetDir
  $sc.Description = "Start LAN Video Render Server"
  $sc.Save()
  Write-Host "  [OK] Created Desktop shortcut: Start LAN Render Server" -ForegroundColor Green
} catch {
  Write-Host "  [!] Skipped Desktop shortcut." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Setup complete! Starting LAN Render Server now..." -ForegroundColor Green
Write-Host "Keep this window open while rendering from your other PC." -ForegroundColor Yellow
Write-Host ""

Set-Location $TargetDir
$env:PORT = "$Port"
node server/server.mjs
