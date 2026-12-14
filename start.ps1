param([int]$Port = 8000, [switch]$OpenBrowser, [switch]$Rebuild)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $backendPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
    if (!(Test-Path -LiteralPath $backendPython)) {
        throw 'Run uv sync --locked to install the backend dependencies.'
    }

    if ($Rebuild -or !(Test-Path -LiteralPath 'dist\index.html' -PathType Leaf)) {
        $pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
        if (!$pnpm) {
            throw 'The frontend must be built, but pnpm is not available on PATH. Install pnpm and run pnpm install --frozen-lockfile before building.'
        }
        & $pnpm.Source build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    if ($OpenBrowser) {
        & $backendPython -m server.main --port $Port
    } else {
        & $backendPython -m uvicorn server.main:app --host 127.0.0.1 --port $Port
    }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
