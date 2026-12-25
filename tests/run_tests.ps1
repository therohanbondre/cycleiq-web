#!/usr/bin/env pwsh
# CycleIQ — Test Runner Script
# Run from: c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\cycleiq-web

param(
    [switch]$BackendOnly,
    [switch]$FrontendOnly,
    [switch]$SkipPhysical
)

$ErrorActionPreference = "Continue"
$PASS = 0
$FAIL = 0

Write-Host "═══════════════════════════════════════" -ForegroundColor Cyan
Write-Host " CYCLE IQ — Automated Test Runner" -ForegroundColor Cyan
Write-Host "═══════════════════════════════════════" -ForegroundColor Cyan

# ── FRONTEND UNIT TESTS ──────────────────────────────────
if (-not $BackendOnly) {
    Write-Host "`n[1/2] Frontend Unit Tests (validator.js)" -ForegroundColor Yellow
    if (Get-Command node -ErrorAction SilentlyContinue) {
        if (-not (Test-Path "node_modules/canvas")) {
            Write-Host "  Installing canvas..." -ForegroundColor Gray
            npm install canvas --silent 2>$null
        }
        node tests/unit/test_validator_unit.js
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  ✅ Frontend tests PASSED" -ForegroundColor Green
            $PASS++
        } else {
            Write-Host "  ❌ Frontend tests FAILED" -ForegroundColor Red
            $FAIL++
        }
    } else {
        Write-Host "  ⚠ node.js not found — skipping frontend tests" -ForegroundColor Yellow
    }
}

# ── BACKEND UNIT + INTEGRATION TESTS ───────────────────
if (-not $FrontendOnly) {
    Write-Host "`n[2/2] Backend Tests (pytest)" -ForegroundColor Yellow
    $ML_PATH = "c:\Users\Lenovo\Documents\PathyaHealth 2\Project Test Strip Analyser\Project Test Strip Analyser\apps\ml-service"

    if (Test-Path $ML_PATH) {
        Push-Location $ML_PATH
        if (Get-Command pytest -ErrorAction SilentlyContinue) {
            pytest tests/ -v --tb=short -q 2>&1 | Tee-Object -FilePath "tests\test_reports\pytest_output.txt"
            if ($LASTEXITCODE -eq 0) {
                Write-Host "  ✅ Backend tests PASSED" -ForegroundColor Green
                $PASS++
            } else {
                Write-Host "  ⚠ Backend tests completed with some failures" -ForegroundColor Yellow
                $FAIL++
            }
        } else {
            Write-Host "  Installing pytest..." -ForegroundColor Gray
            pip install pytest httpx --quiet
            pytest tests/ -v --tb=short -q
        }
        Pop-Location
    } else {
        Write-Host "  ⚠ ML service path not found — skipping backend tests" -ForegroundColor Yellow
    }
}

# ── SUMMARY ──────────────────────────────────────────────
Write-Host "`n═══════════════════════════════════════" -ForegroundColor Cyan
Write-Host " TEST RUN SUMMARY" -ForegroundColor Cyan
Write-Host "═══════════════════════════════════════" -ForegroundColor Cyan
Write-Host " Test suites passed:  $PASS" -ForegroundColor Green
Write-Host " Test suites failed:  $FAIL" -ForegroundColor Red
Write-Host ""
Write-Host " Reports saved to: tests/test_reports/" -ForegroundColor Gray
Write-Host " Physical tests: See CAMERA_TEST_CHECKLIST.md" -ForegroundColor Gray
Write-Host "═══════════════════════════════════════" -ForegroundColor Cyan
