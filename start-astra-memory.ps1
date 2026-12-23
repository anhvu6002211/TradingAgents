# Opt-in Claude Code session. Does not change the default model or register a global server.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $config = Join-Path $PSScriptRoot 'project-memory\astra.mcp.json'
    foreach ($file in @($config, '.venv\Scripts\python.exe', 'project-memory\server.py')) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing: $file" }
    }
    $database = Join-Path $env:LOCALAPPDATA 'TradingAgentsMemory\projects\tradingagents\memory.sqlite3'
    if (-not (Test-Path -LiteralPath $database -PathType Leaf)) {
        throw 'Memory database missing. Check the Windows profile before initializing or restoring it.'
    }
    & claude --model 'jpt/gpt-6.3-astra' --mcp-config $config
    if ($LASTEXITCODE -ne 0) { throw "Claude Code exited with code $LASTEXITCODE" }
} finally {
    Pop-Location
}
