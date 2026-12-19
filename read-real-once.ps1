# Default: one read of all supported symbols. -Symbol: check only one symbol.
# -Monitor: localhost, read-only quotes and account status, no AI.
[CmdletBinding(DefaultParameterSetName='Check')]
param(
    [Parameter(ParameterSetName='Monitor', Mandatory=$true)][switch]$Monitor,
    [Parameter(ParameterSetName='Check')]
    [ValidateSet('EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc')][string]$Symbol
)
$ErrorActionPreference = 'Stop'
$terminals = @(Get-Process -Name terminal64 -ErrorAction SilentlyContinue)
if ($terminals.Count -ne 1 -or -not $terminals[0].MainWindowHandle -or -not $terminals[0].Path) {
    throw 'Expected exactly one open MT5 terminal.'
}
$terminal = $terminals[0]
$pin = [regex]::Match($terminal.MainWindowTitle, '^\s*(\d+)\s*[:\-]\s*(Exness-MT5Real\d+)\b')
if (-not $pin.Success) { throw 'Cannot pin the current REAL account and server. No connection attempted.' }
$entry = Join-Path $PSScriptRoot '.forex-desk\full-astra-offline-build\forex\desk-main.js'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf) -or -not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Missing isolated build or project Python.'
}
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = (Get-Command node.exe -CommandType Application).Source
$start.WorkingDirectory = $PSScriptRoot
$start.UseShellExecute = $false
if ($Monitor) {
    $monitorEntry = Join-Path $PSScriptRoot 'tools\desk-monitor.mjs'
    $start.Arguments = '"' + $monitorEntry + '"'
} else {
    $start.Arguments = '"' + $entry + '" --check --real-readonly'
}
$envs = $start.EnvironmentVariables
$envs.Clear()
foreach ($k in 'SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE') {
    $value = [Environment]::GetEnvironmentVariable($k)
    if ($value) { $envs[$k] = $value }
}
$envs['FOREX_DESK_DIR'] = Join-Path $PSScriptRoot '.forex-desk\profiles\real-readonly-once'
$envs['FOREX_AI_MAX_RUNS_PER_DAY'] = '0'
$envs['FOREX_AI_MAX_TOKENS_PER_DAY'] = '0'
$envs['FOREX_AI_MAX_COST_PER_DAY'] = '0'
$envs['MT5_PYTHON'] = $python
$envs['MT5_TERMINAL_PATH'] = $terminal.Path
$envs['MT5_LOGIN'] = $pin.Groups[1].Value
$envs['MT5_SERVER'] = $pin.Groups[2].Value
$envs['MT5_TRADING_ENABLED'] = '0'
$envs['MT5_RECONNECT_ATTEMPTS'] = '1'
$envs['MT5_PER_TRADE_RISK_PCT'] = '0.01'
$envs['MT5_MAX_TOTAL_RISK_PCT'] = '0.01'
# Existing Cent fee profile only. The bridge rejects a different currency.
$symbols = @('EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc')
if ($Symbol) { $symbols = @($symbols | Where-Object { $_ -eq $Symbol }) }
$envs['MT5_ALLOWED_SYMBOLS'] = $symbols -join ','
$envs['MT5_COSTS_CURRENCY'] = 'VNC'
foreach ($symbol in $symbols) { $envs['MT5_ESTIMATED_COSTS_PER_LOT_' + $symbol.ToUpperInvariant()] = '0' }
$child = [System.Diagnostics.Process]::Start($start)
try {
    $child.WaitForExit()
    if ($child.ExitCode -ne 0) { throw 'Read-only data not ready. See HOLD/BLOCKED above.' }
} finally { $child.Dispose() }
