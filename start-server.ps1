param(
  [int]$Port = 8787,
  [string]$Token = ""
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# Ensure Windows Firewall allows inbound LAN traffic on this port
$ruleName = "LAN Render Server ($Port)"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  Write-Host "Adding Windows Firewall rule for TCP port $Port (requires Admin if prompted)..." -ForegroundColor Yellow
  try {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
    Write-Host "Firewall rule added." -ForegroundColor Green
  } catch {
    Write-Warning "Could not add firewall rule automatically. If other PCs cannot connect, allow TCP port $Port in Windows Defender Firewall."
  }
}

$env:PORT = "$Port"
if ($Token) { $env:RENDER_TOKEN = $Token }

node server/server.mjs
