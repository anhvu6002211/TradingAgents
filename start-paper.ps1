# Independent, read-only simulation. Do not source start-desk.ps1.
$ErrorActionPreference = 'Stop'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
$runner = Join-Path $PSScriptRoot 'mt5-bridge\paper_runner.py'
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Missing project Python environment (.venv).' }
Write-Host 'PAPER ONLY | No orders, no AI. Use a manually signed-in USC terminal. Ctrl+C to stop.'
& $python -I -B -u $runner
if ($LASTEXITCODE -ne 0) { throw "Paper scanner stopped ($LASTEXITCODE). Check the message above before restarting." }
