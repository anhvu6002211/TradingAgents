# Single-symbol analysis. No arguments = offline gate check. Never start the normal Desk worker.
[CmdletBinding(DefaultParameterSetName='Check')]
param(
    [ValidateSet('EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc')][string]$Symbol='EURUSDc',
    [Parameter(ParameterSetName='Run')][switch]$Once,
    [Parameter(ParameterSetName='Run')][switch]$PayAsYouGo,
    [Parameter(ParameterSetName='Watch',Mandatory=$true)][switch]$Watch,
    [Parameter(ParameterSetName='Watch')][switch]$Offline,
    [Parameter(ParameterSetName='History')][switch]$History,
    [Parameter(ParameterSetName='Check')][switch]$Check
)
$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'tools\full-astra-once.mjs'
$build = Join-Path $PSScriptRoot '.forex-desk\full-astra-offline-build\forex\desk-runner.js'
if (-not (Test-Path -LiteralPath $build -PathType Leaf)) { throw 'Build first: node node_modules/typescript/bin/tsc -p tsconfig.build.json --outDir .forex-desk/full-astra-offline-build --noEmitOnError' }
$node = (Get-Command node.exe -CommandType Application).Source
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $node
$start.WorkingDirectory = $PSScriptRoot
$start.UseShellExecute = $false
$vars = $start.EnvironmentVariables
$vars.Clear()
foreach ($k in 'SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','FOREX_AI_MAX_RUNS_PER_DAY','FOREX_AI_MAX_TOKENS_PER_DAY','FOREX_AI_MAX_COST_PER_DAY') {
    $v = [Environment]::GetEnvironmentVariable($k)
    if ($v) { $vars[$k] = $v }
}
$vars['MT5_TRADING_ENABLED'] = '0'
$vars['NODE_DISABLE_COMPILE_CACHE'] = '1'
function Invoke-Isolated([string]$Mode) {
    $start.Arguments = '"' + $entry + '" --' + $Mode + ' ' + $Symbol
    $child = [System.Diagnostics.Process]::Start($start)
    try {
        $child.WaitForExit()
        if ($child.ExitCode -ne 0) { throw 'HOLD / BLOCKED. No automatic retry.' }
    } finally {
        if (-not $child.HasExited) { $child.Kill() }
        $child.Dispose()
    }
}
if ($History) { Invoke-Isolated 'history'; return }
if (($env:MT5_TRADING_ENABLED -and $env:MT5_TRADING_ENABLED -ne '0') -or $env:MT5_PASSWORD) { throw 'BLOCKED: unsafe parent environment.' }
if ($Offline) { Invoke-Isolated 'offline'; return }
if ($PayAsYouGo -and -not $Once) { throw 'PAYG requires -Once.' }
if (-not ($Watch -or $PayAsYouGo)) {
    Invoke-Isolated 'check'
    if (-not $Once) { return }
}
# Only after the local gate; no login or password. Bind exactly one visible terminal.
$terminals = @(Get-Process -Name terminal64 -ErrorAction SilentlyContinue)
if ($terminals.Count -ne 1 -or -not $terminals[0].MainWindowHandle -or -not $terminals[0].Path) { throw 'BLOCKED: expected one visible terminal.' }
$terminal = $terminals[0]
$pin = [regex]::Match($terminal.MainWindowTitle, '^\s*(\d+)\s*[:\-]\s*(Exness-MT5Real\d+)\b')
if (-not $pin.Success) { throw 'BLOCKED: REAL terminal identity unavailable.' }
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Missing project Python.' }
$vars['MT5_PYTHON'] = $python
$vars['MT5_TERMINAL_PATH'] = $terminal.Path
$vars['MT5_LOGIN'] = $pin.Groups[1].Value
$vars['MT5_SERVER'] = $pin.Groups[2].Value
$vars['MT5_RECONNECT_ATTEMPTS'] = '1'
$vars['MT5_PER_TRADE_RISK_PCT'] = '0.01'
$vars['MT5_MAX_TOTAL_RISK_PCT'] = '0.01'
$vars['MT5_ALLOWED_SYMBOLS'] = $Symbol
$vars['MT5_COSTS_CURRENCY'] = 'VNC'
$vars['MT5_ESTIMATED_COSTS_PER_LOT_' + $Symbol.ToUpperInvariant()] = '0'
if ($env:TRADINGAGENTS_MODEL_API_KEY) { $vars['TRADINGAGENTS_MODEL_API_KEY'] = $env:TRADINGAGENTS_MODEL_API_KEY }
try {
    if ($Watch) { Invoke-Isolated 'watch' }
    elseif ($PayAsYouGo) { Invoke-Isolated 'once-payg' }
    else { Invoke-Isolated 'once' }
} finally { $vars.Remove('TRADINGAGENTS_MODEL_API_KEY') }
