# Build script for Windows PowerShell
$ErrorActionPreference = "Stop"

Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  Genome Aligner Viewer - Build Script  " -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# Check prerequisites
Write-Host "[1/5] Checking prerequisites..." -ForegroundColor Yellow

# Check Rust
try {
    $rustVersion = rustc --version 2>&1
    Write-Host "  ✓ Rust: $rustVersion" -ForegroundColor Green
} catch {
    Write-Host "  ✗ Rust not found. Install from https://rustup.rs/" -ForegroundColor Red
    exit 1
}

# Check wasm-pack
try {
    $wasmPackVersion = wasm-pack --version 2>&1
    Write-Host "  ✓ wasm-pack: $wasmPackVersion" -ForegroundColor Green
} catch {
    Write-Host "  ✗ wasm-pack not found. Install with: cargo install wasm-pack" -ForegroundColor Red
    exit 1
}

# Check Node.js
try {
    $nodeVersion = node --version 2>&1
    Write-Host "  ✓ Node.js: $nodeVersion" -ForegroundColor Green
} catch {
    Write-Host "  ✗ Node.js not found. Install from https://nodejs.org/" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "[2/5] Building Wasm module..." -ForegroundColor Yellow

Set-Location wasm
wasm-pack build --target web --out-dir ../client/src/wasm
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ✗ Wasm build failed" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ Wasm module built successfully" -ForegroundColor Green
Set-Location ..

Write-Host ""
Write-Host "[3/5] Installing server dependencies..." -ForegroundColor Yellow

Set-Location server
npm install
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ✗ Server dependencies install failed" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ Server dependencies installed" -ForegroundColor Green

Write-Host ""
Write-Host "[4/5] Building server..." -ForegroundColor Yellow

npm run build
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ✗ Server build failed" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ Server built successfully" -ForegroundColor Green
Set-Location ..

Write-Host ""
Write-Host "[5/5] Building client..." -ForegroundColor Yellow

Set-Location client
npm install
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ✗ Client dependencies install failed" -ForegroundColor Red
    exit 1
}

npm run build
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ✗ Client build failed" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ Client built successfully" -ForegroundColor Green
Set-Location ..

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  Build completed successfully!          " -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "To start the server:" -ForegroundColor White
Write-Host "  npm start" -ForegroundColor Gray
Write-Host ""
Write-Host "To start development mode:" -ForegroundColor White
Write-Host "  npm run dev" -ForegroundColor Gray
Write-Host ""
