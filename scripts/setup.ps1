# ====================================================================
#  CHROMETETHER: Dual-Tier Browser & Live Chrome Automation Toolkit
#  Keep this file ASCII-only: Windows PowerShell 5.1 reads scripts
#  without a BOM in the ANSI code page, and UTF-8 symbols break parsing.
# ====================================================================

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectDir = Split-Path -Parent $ScriptDir
$Cli = Join-Path $ProjectDir "bin\chrometether.js"

Set-Location $ProjectDir

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "    CHROMETETHER: Live Chrome Automation & Web Reader       " -ForegroundColor Yellow
Write-Host "    (ZCode, OpenCode, Claude Code, Cursor, Windsurf, Cline) " -ForegroundColor Gray
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Check Node.js runtime
Write-Host "[1/4] Checking prerequisites..." -ForegroundColor White
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "  [X] Node.js is required but was not found in PATH." -ForegroundColor Red
    Write-Host "      Install Node.js from https://nodejs.org and run this script again." -ForegroundColor Yellow
    exit 1
}
$nodeVersion = & node -v
Write-Host "  [OK] Node.js detected: $nodeVersion" -ForegroundColor Green

# 2. Check dependencies
Write-Host "[2/4] Verifying dependencies..." -ForegroundColor White
if (-not (Test-Path (Join-Path $ProjectDir "node_modules"))) {
    Write-Host "  Installing project dependencies (npm install)..." -ForegroundColor Yellow
    & npm install
    $npmExit = $LASTEXITCODE
    if ($npmExit -ne 0) {
        Write-Host "  [X] npm install failed (exit code $npmExit)." -ForegroundColor Red
        exit $npmExit
    }
} else {
    Write-Host "  [OK] Dependencies already installed in node_modules." -ForegroundColor Green
}

# 3. Detect agents
Write-Host "[3/4] Scanning local AI Agent environments..." -ForegroundColor White
& node $Cli status
if ($LASTEXITCODE -ne 0) {
    Write-Host "  [!] Agent scan reported a problem (exit code $LASTEXITCODE); continuing." -ForegroundColor Yellow
}

Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "Select an installation action:" -ForegroundColor Yellow
Write-Host "  [1] Install to ALL detected Agent configurations (Recommended)" -ForegroundColor Cyan
Write-Host "  [2] Install to ZCode (Z.ai)" -ForegroundColor White
Write-Host "  [3] Install to OpenCode CLI" -ForegroundColor White
Write-Host "  [4] Install to Claude Code CLI" -ForegroundColor White
Write-Host "  [5] Install to Claude Desktop" -ForegroundColor White
Write-Host "  [6] Install to Cursor IDE" -ForegroundColor White
Write-Host "  [7] Install to Windsurf" -ForegroundColor White
Write-Host "  [8] Install to Roo Code / Cline (VS Code)" -ForegroundColor White
Write-Host "  [9] Run Diagnostics / Health Check" -ForegroundColor Green
Write-Host "  [0] Exit" -ForegroundColor Red
Write-Host ""

$choice = Read-Host "Enter your choice [0-9, default 1]"
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = "1" }
$choice = $choice.Trim()

$exitCode = 0
switch ($choice) {
    "1" { & node $Cli install all; $exitCode = $LASTEXITCODE }
    "2" { & node $Cli install zcode; $exitCode = $LASTEXITCODE }
    "3" { & node $Cli install opencode; $exitCode = $LASTEXITCODE }
    "4" { & node $Cli install claude-code; $exitCode = $LASTEXITCODE }
    "5" { & node $Cli install claude-desktop; $exitCode = $LASTEXITCODE }
    "6" { & node $Cli install cursor; $exitCode = $LASTEXITCODE }
    "7" { & node $Cli install windsurf; $exitCode = $LASTEXITCODE }
    "8" {
        & node $Cli install roo-code
        $exitCode = $LASTEXITCODE
        & node $Cli install cline
        if ($LASTEXITCODE -ne 0) { $exitCode = $LASTEXITCODE }
    }
    "9" { & node $Cli test; $exitCode = $LASTEXITCODE }
    "0" {
        Write-Host "Installation canceled." -ForegroundColor Gray
        exit 0
    }
    Default {
        Write-Host "Invalid choice '$choice'. Run the script again and choose 0-9." -ForegroundColor Red
        exit 1
    }
}

Write-Host ""
if ($exitCode -ne 0) {
    Write-Host "[4/4] Finished with errors (exit code $exitCode). Review the messages above." -ForegroundColor Red
    exit $exitCode
}
Write-Host "[4/4] Installation process complete!" -ForegroundColor Green
Write-Host "Restart your target AI Agent to load the newly registered MCP servers." -ForegroundColor Yellow
Write-Host ""
