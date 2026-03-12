# OpenClaw + MT5 Windows Deployment Script
# Run this as Administrator on the Windows EC2 instance

param(
    [string]$AnthropicApiKey = "",
    [int]$MT5Port = 7777,
    [double]$MaxLotSize = 0.1
)

$ErrorActionPreference = "Stop"
$OpenClawDir = "C:\openclaw"

Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  OpenClaw + MT5 Deployment Script" -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

# ── Step 1: Install Node.js 22 ──
Write-Host "[1/6] Checking Node.js..." -ForegroundColor Yellow
$nodeVersion = $null
try { $nodeVersion = (node --version 2>$null) } catch {}

if ($nodeVersion -and $nodeVersion -match "v2[2-9]") {
    Write-Host "  Node.js $nodeVersion already installed." -ForegroundColor Green
} else {
    Write-Host "  Installing Node.js 22 LTS..." -ForegroundColor Yellow
    $nodeInstallerUrl = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-x64.msi"
    $nodeInstallerPath = "$env:TEMP\node-installer.msi"
    Invoke-WebRequest -Uri $nodeInstallerUrl -OutFile $nodeInstallerPath -UseBasicParsing
    Start-Process msiexec.exe -ArgumentList "/i `"$nodeInstallerPath`" /qn /norestart" -Wait -NoNewWindow
    # Refresh PATH
    $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("PATH", "User")
    Write-Host "  Node.js installed: $(node --version)" -ForegroundColor Green
}

# ── Step 2: Install pnpm ──
Write-Host "[2/6] Checking pnpm..." -ForegroundColor Yellow
$pnpmVersion = $null
try { $pnpmVersion = (pnpm --version 2>$null) } catch {}

if ($pnpmVersion) {
    Write-Host "  pnpm $pnpmVersion already installed." -ForegroundColor Green
} else {
    Write-Host "  Installing pnpm..." -ForegroundColor Yellow
    npm install -g pnpm@10.23.0
    $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("PATH", "User")
    Write-Host "  pnpm installed: $(pnpm --version)" -ForegroundColor Green
}

# ── Step 3: Setup project directory ──
Write-Host "[3/6] Setting up project directory..." -ForegroundColor Yellow
if (-not (Test-Path $OpenClawDir)) {
    Write-Host "  ERROR: Project files not found at $OpenClawDir" -ForegroundColor Red
    Write-Host "  Please copy the openclaw project folder to C:\openclaw first." -ForegroundColor Red
    Write-Host "  You can drag-and-drop via RDP or use SCP." -ForegroundColor Red
    exit 1
}
Write-Host "  Project directory found at $OpenClawDir" -ForegroundColor Green

# ── Step 4: Install dependencies ──
Write-Host "[4/6] Installing dependencies..." -ForegroundColor Yellow
Push-Location $OpenClawDir
pnpm install --frozen-lockfile 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host "  Frozen lockfile failed, running regular install..." -ForegroundColor Yellow
    pnpm install
}
Pop-Location
Write-Host "  Dependencies installed." -ForegroundColor Green

# ── Step 5: Create .env file ──
Write-Host "[5/6] Configuring environment..." -ForegroundColor Yellow
$envFile = "$OpenClawDir\.env"

if ($AnthropicApiKey -eq "") {
    $AnthropicApiKey = Read-Host "  Enter your Anthropic API Key (sk-ant-...)"
}

$envContent = @"
ANTHROPIC_API_KEY=$AnthropicApiKey
MT5_WS_PORT=$MT5Port
MAX_LOT_SIZE=$MaxLotSize
"@

Set-Content -Path $envFile -Value $envContent -Encoding UTF8
Write-Host "  .env created at $envFile" -ForegroundColor Green

# ── Step 6: Windows Firewall rule for MT5 port ──
Write-Host "[6/6] Configuring firewall..." -ForegroundColor Yellow
$ruleName = "OpenClaw MT5 TCP Port"
$existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if (-not $existingRule) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $MT5Port -Action Allow | Out-Null
    Write-Host "  Firewall rule added for port $MT5Port" -ForegroundColor Green
} else {
    Write-Host "  Firewall rule already exists." -ForegroundColor Green
}

# ── Done ──
Write-Host "" 
Write-Host "============================================" -ForegroundColor Green
Write-Host "  Setup Complete!" -ForegroundColor Green
Write-Host "============================================" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Install MetaTrader 5 from your broker" -ForegroundColor White
Write-Host "  2. Copy mt5_server.mq5 to MT5 Experts folder:" -ForegroundColor White
Write-Host "     $OpenClawDir\workspace\skills\mt5\mt5_server.mq5" -ForegroundColor Gray
Write-Host "     -> C:\Users\$env:USERNAME\AppData\Roaming\MetaQuotes\Terminal\<ID>\MQL5\Experts\" -ForegroundColor Gray
Write-Host "  3. Compile and attach the EA to any chart in MT5" -ForegroundColor White
Write-Host "  4. Enable AutoTrading in MT5 toolbar" -ForegroundColor White
Write-Host "  5. Start OpenClaw:" -ForegroundColor White
Write-Host "     cd $OpenClawDir" -ForegroundColor Gray
Write-Host "     node openclaw.mjs gateway run" -ForegroundColor Gray
Write-Host ""
Write-Host "To test the MT5 connection:" -ForegroundColor Cyan
Write-Host "     node test_mt5.js" -ForegroundColor Gray
