$ErrorActionPreference = 'Stop'

$mkcert = Get-Command mkcert -ErrorAction SilentlyContinue
if (-not $mkcert) {
    Write-Host "mkcert is not installed or not in PATH." -ForegroundColor Red
    Write-Host "Install it with: winget install FiloSottile.mkcert" -ForegroundColor Yellow
    exit 1
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$certsDir = Join-Path $projectRoot 'certs'
if (-not (Test-Path $certsDir)) {
    New-Item -ItemType Directory -Path $certsDir | Out-Null
}

$certFile = Join-Path $certsDir 'cert.pem'
$keyFile = Join-Path $certsDir 'key.pem'

# Detect non-virtual IPv4 LAN addresses
$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
        $_.IPAddress -ne '127.0.0.1' -and
        $_.InterfaceAlias -notmatch 'Loopback|vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Bluetooth'
    } |
    Select-Object -ExpandProperty IPAddress -Unique

$hosts = @('localhost', '127.0.0.1', '::1') + $lanIps

Write-Host "Installing local mkcert Root CA (if not already installed)..." -ForegroundColor Cyan
& mkcert -install

Write-Host "Generating TLS certificate for: $($hosts -join ', ')" -ForegroundColor Cyan
& mkcert -cert-file $certFile -key-file $keyFile @hosts

$caRoot = (& mkcert -CAROOT).Trim()
$rootCaPath = Join-Path $caRoot 'rootCA.pem'

Write-Host "`nCertificates generated:" -ForegroundColor Green
Write-Host "  Cert: $certFile"
Write-Host "  Key : $keyFile"

Write-Host "`nNext: Transfer rootCA.pem to your iPhone (AirDrop / iCloud / email) and enable full trust:" -ForegroundColor Yellow
Write-Host "  Root CA file: $rootCaPath"
Write-Host "  iPhone Path : Settings > General > About > Certificate Trust Settings"

Write-Host "`nNext: Allow inbound TCP 3443 on Private network in an elevated PowerShell:" -ForegroundColor Yellow
Write-Host '  New-NetFirewallRule -DisplayName "iPhone Webcam HTTPS (3443)" -Direction Inbound -Protocol TCP -LocalPort 3443 -Action Allow -Profile Private'
