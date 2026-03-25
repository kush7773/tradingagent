# snapshot.ps1 - Save a named version of the bot
# Usage: .\scripts\snapshot.ps1 "removed-filter5-limit-orders"
# Or run with no args and it will prompt you

param(
    [string]$Description = ""
)

if (-not $Description) {
    $Description = Read-Host "Describe this version (e.g. removed-filter5, increased-rr-to-3, added-news-filter)"
}

if (-not $Description) {
    Write-Host "ERROR: Description is required." -ForegroundColor Red
    exit 1
}

# Sanitize: lowercase, spaces to hyphens, remove special chars
$slug = $Description.ToLower() -replace '[^a-z0-9\-]', '-' -replace '-+', '-' -replace '^-|-$', ''
$timestamp = Get-Date -Format "yyyy-MM-dd_HH-mm"
$folderName = "${timestamp}_${slug}"
$snapshotDir = "workspace\versions\$folderName"

Write-Host ""
Write-Host "[SNAPSHOT] Creating snapshot: $folderName" -ForegroundColor Cyan

# Create version folder
New-Item -ItemType Directory -Path $snapshotDir -Force | Out-Null

# Files to snapshot
$files = @(
    "workspace\skills\mt5\live_trader.js",
    "workspace\skills\mt5\backtest_v2.js",
    "workspace\skills\mt5\run_multiyear.js",
    "workspace\skills\mt5\news_filter.js",
    "workspace\data\live_config.json",
    "workspace\data\live_state.json"
)

foreach ($file in $files) {
    if (Test-Path $file) {
        $leaf = [System.IO.Path]::GetFileName($file)
        $dest = "$snapshotDir\$leaf"
        Copy-Item $file $dest
        Write-Host "  [OK] $file" -ForegroundColor Green
    } else {
        Write-Host "  [SKIP] $file (not found)" -ForegroundColor Yellow
    }
}

# Write a README in the snapshot folder
$restoreLine = "To restore: copy .js files to workspace\skills\mt5\ and live_config.json to workspace\data\"
$readmeLines = @(
    "Snapshot: $folderName",
    "Date: $timestamp",
    "Description: $Description",
    "",
    "Files:",
    "  live_trader.js    - main bot logic",
    "  backtest_v2.js    - strategy engine + filters",
    "  run_multiyear.js  - multi-year backtest runner",
    "  news_filter.js    - ForexFactory news filter",
    "  live_config.json  - live parameter overrides",
    "  live_state.json   - bot state at time of snapshot",
    "",
    $restoreLine
)
$readmeLines | Out-File "$snapshotDir\README.md" -Encoding UTF8

Write-Host ""
Write-Host "[SNAPSHOT] Saved to: $snapshotDir" -ForegroundColor Cyan

# Git config (required on fresh VPS)
$gitName = git config user.name 2>$null
$gitEmail = git config user.email 2>$null
if (-not $gitName)  { git config user.name  "clawdbot" }
if (-not $gitEmail) { git config user.email "clawdbot@localhost" }

# Git commit
Write-Host ""
Write-Host "[GIT] Committing..." -ForegroundColor Cyan
git add "workspace\versions\$folderName"
git add "workspace\skills\mt5\live_trader.js"
git add "workspace\skills\mt5\backtest_v2.js"
git add "workspace\skills\mt5\run_multiyear.js"
git add "workspace\skills\mt5\news_filter.js"
git add "workspace\data\live_config.json" 2>$null

$commitMsg = "snapshot($slug): $Description"
git commit -m $commitMsg

if ($LASTEXITCODE -eq 0) {
    Write-Host "[OK] Git commit: $commitMsg" -ForegroundColor Green
} else {
    Write-Host "[WARN] Nothing new to commit (files unchanged)" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Done. To see all your versions:" -ForegroundColor White
Write-Host "  ls workspace\versions\" -ForegroundColor Gray
