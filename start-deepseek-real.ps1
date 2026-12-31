# Historical read-only by default. -Live selects the separate, initially OFF entry path.
[CmdletBinding()]
param([switch]$Live, [decimal]$CostsPerLotVnc, [switch]$LiveLimits, [string[]]$FullModels = @(),
      [switch]$Portfolio, [switch]$ScannerTop1, [decimal]$ScannerCostsPerLotVnc, [switch]$AstraDefault)
# Opt-in only. Do not change the bootstrap model or bypass the live selector.
if ($AstraDefault -and (-not $Live -or $FullModels.Count -gt 0)) {
    throw 'AstraDefault requires -Live and the unfiltered provider catalog (omit -FullModels).'
}
if ($Portfolio -and (-not $Live -or $LiveLimits)) { throw 'Portfolio requires the four-market Live profile without broker LIMIT orders.' }
if ($ScannerTop1 -and (-not $Live -or -not $Portfolio -or $env:DESK_SCANNER_SHADOW -eq '0' -or
    -not $PSBoundParameters.ContainsKey('ScannerCostsPerLotVnc') -or $ScannerCostsPerLotVnc -lt 0)) {
    throw 'ScannerTop1 requires Live, Portfolio, scanner enabled and verified conservative round-trip fees per lot in VNC for all 23 secondary FX pairs. Use 0 only if verified.'
}
# Optional filter on ViLao discovery. Omit to show all IDs returned for the configured key.
if ($FullModels.Count -gt 0 -and -not $Live) { throw 'The historical read-only profile has a fixed model.' }
if ($FullModels.Count -gt 11) { throw 'At most 11 additional models.' }
foreach ($id in $FullModels) {
    if ($id.Length -gt 120 -or $id -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.@-]*\z') { throw 'Expected provider/model IDs.' }
}
if ($LiveLimits -and -not $Live) { throw 'LiveLimits requires the explicit Live profile.' }
if ($Live -and (-not $PSBoundParameters.ContainsKey('CostsPerLotVnc') -or $CostsPerLotVnc -lt 0)) {
    throw 'Specify -CostsPerLotVnc: conservative round-trip commission and fees per lot in VNC for all five trading symbols including ETHUSDc. Use 0 only if verified.'
}
$ErrorActionPreference = 'Stop'
if (($env:MT5_TRADING_ENABLED -and $env:MT5_TRADING_ENABLED -ne '0') -or $env:MT5_PASSWORD) {
    throw 'BLOCKED: set MT5_TRADING_ENABLED=0 and remove MT5_PASSWORD from this shell.'
}
if ([string]::IsNullOrWhiteSpace($env:TRADINGAGENTS_MODEL_API_KEY)) {
    throw 'Missing TRADINGAGENTS_MODEL_API_KEY in this PowerShell session.'
}
if (-not [string]::IsNullOrWhiteSpace($env:FOREX_AI_MAX_COST_PER_DAY)) {
    throw 'BLOCKED: this build cannot enforce a monetary ceiling. Existing cost setting preserved.'
}
$entry = Join-Path $PSScriptRoot '.forex-desk\historical-smoke-hj1Cr2\snapshot\dist\forex\desk-main.js'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf) -or -not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Missing isolated DeepSeek build or project Python.'
}
$terminals = @(Get-Process -Name terminal64 -ErrorAction SilentlyContinue)
if ($terminals.Count -ne 1 -or -not $terminals[0].MainWindowHandle -or -not $terminals[0].Path) {
    throw 'Expected exactly one visible MT5 terminal.'
}
$terminal = $terminals[0]
$pin = [regex]::Match($terminal.MainWindowTitle, '^\s*(\d+)\s*[:\-]\s*(Exness-MT5Real\d+)\b')
if (-not $pin.Success) { throw 'Cannot confirm the signed-in Exness REAL account.' }
if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 8795) {
    throw 'Port 8795 is already in use. No Desk started.'
}
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = (Get-Command node.exe -CommandType Application).Source
$start.WorkingDirectory = $PSScriptRoot
$start.UseShellExecute = $false
$start.Arguments = '"' + $entry + '" --real-readonly --analyze-now'
$vars = $start.EnvironmentVariables
$vars.Clear()
foreach ($k in 'SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','TRADINGAGENTS_MODEL_API_KEY') {
    $v = [Environment]::GetEnvironmentVariable($k, 'Process')
    if ($v) { $vars[$k] = $v }
}
$profile = Join-Path $PSScriptRoot '.forex-desk\profiles\deepseek-real-readonly'
$vars['FOREX_DESK_DIR'] = $profile
$vars['TRADINGAGENTS_HOME'] = Join-Path $profile 'home'
$vars['TRADINGAGENTS_SYNC'] = 'off'
$vars['TRADINGAGENTS_BASE_URL'] = 'https://api.vilao.ai/v1'
$vars['TRADINGAGENTS_MODEL'] = 'chib/deepseek-v4.1-flash'
if ($AstraDefault) { $vars['DESK_ASTRA_DEFAULT'] = '1' }
if ($FullModels.Count -gt 0) { $vars['DESK_FULL_MODELS'] = $FullModels -join ',' }
$vars['FOREX_WEB_PORT'] = '8795'
if ($Live -and $env:DESK_SCANNER_SHADOW -ne '0') { $vars['DESK_SCANNER_SHADOW'] = '1' }
$vars['FOREX_AI_MAX_RUNS_PER_DAY'] = 'unlimited'
$vars['FOREX_AI_MAX_TOKENS_PER_DAY'] = 'unlimited'
$vars['FOREX_MAX_RUNS_PER_SYMBOL_PER_DAY'] = 'unlimited'
$vars['MT5_PYTHON'] = $python
$vars['MT5_TERMINAL_PATH'] = $terminal.Path
$vars['MT5_LOGIN'] = $pin.Groups[1].Value
$vars['MT5_SERVER'] = $pin.Groups[2].Value
$vars['MT5_READONLY_ACCOUNT'] = 'real'
$vars['MT5_TRADING_ENABLED'] = '0'
$vars['MT5_RECONNECT_ATTEMPTS'] = '1'
$vars['MT5_PER_TRADE_RISK_PCT'] = '0.01'
$vars['MT5_MAX_TOTAL_RISK_PCT'] = '0.01'
if ($Portfolio) {
    $vars['MT5_DESK_PORTFOLIO'] = 'four-v1'
    $vars['MT5_MAX_TOTAL_RISK_PCT'] = '0.04'
}
$vars['MT5_COSTS_CURRENCY'] = 'VNC'
$symbols = @('EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc')
$vars['MT5_ALLOWED_SYMBOLS'] = $symbols -join ','
foreach ($symbol in $symbols) { $vars['MT5_ESTIMATED_COSTS_PER_LOT_' + $symbol.ToUpperInvariant()] = '0' }
if ($Live) {
    $entry = Join-Path $PSScriptRoot 'tools\deepseek-live-main.mjs'
    $build = Join-Path $PSScriptRoot '.forex-desk\deepseek-live-build\forex'
    foreach ($module in @('auto-entry.js', 'desk-review.js', 'hold-diagnostics.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $build $module) -PathType Leaf)) {
            throw "Missing live build module: $module. Rebuild before starting: .\node_modules\.bin\tsc.cmd -p tsconfig.build.json --outDir .forex-desk/deepseek-live-build --noEmitOnError"
        }
    }
    # The fixed V2 preload overlays only the two tested modules; never run a browser-supplied path.
    $start.Arguments = '--import ./tools/desk-bootstrap.mjs "' + $entry + '" --live'
    if ($LiveLimits) {
        $vars['DESK_LIVE_LIMITS'] = '1'
        Write-Host 'LIMIT 60 min | Auto OFF | broker orders can fill after Desk stops'
    }
    # Price distance, not points or account risk. Only the 8795 live profile opts in.
    $vars['MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC'] = '250'
    $vars['FOREX_DESK_DIR'] = Join-Path $PSScriptRoot '.forex-desk\profiles\deepseek-live'
    $vars['TRADINGAGENTS_HOME'] = Join-Path $vars['FOREX_DESK_DIR'] 'home'
    $symbols += 'ETHUSDc'
    $vars['MT5_ALLOWED_SYMBOLS'] = $symbols -join ','
    foreach ($symbol in $symbols) {
        $vars['MT5_ESTIMATED_COSTS_PER_LOT_' + $symbol.ToUpperInvariant()] = $CostsPerLotVnc.ToString([Globalization.CultureInfo]::InvariantCulture)
    }
    if ($ScannerTop1) {
        if ($Portfolio) { $vars['MT5_DESK_PORTFOLIO'] = 'four-top1-v1' }
        $vars['DESK_SCANNER_TOP1'] = '1'
        $vars['MT5_ALLOWED_SYMBOLS'] = 'AUDCADc,AUDCHFc,AUDJPYc,AUDNZDc,AUDUSDc,BTCUSDc,CADJPYc,CHFJPYc,ETHUSDc,EURAUDc,EURCADc,EURCHFc,EURGBPc,EURJPYc,EURNZDc,EURUSDc,GBPAUDc,GBPCADc,GBPCHFc,GBPJPYc,GBPNZDc,GBPUSDc,NZDJPYc,NZDUSDc,USDCADc,USDCHFc,USDJPYc,XAGUSDc,XAUUSDc'
        foreach ($symbol in $vars['MT5_ALLOWED_SYMBOLS'].Split(',')) {
            if ($symbol -in @('BTCUSDc','XAUUSDc') -or ($Portfolio -and $symbol -in @('EURUSDc','GBPUSDc'))) { continue }
            $fee = $ScannerCostsPerLotVnc
            if ($symbol -in $symbols -and $fee -lt $CostsPerLotVnc) { $fee = $CostsPerLotVnc }
            $vars['MT5_ESTIMATED_COSTS_PER_LOT_' + $symbol.ToUpperInvariant()] = $fee.ToString([Globalization.CultureInfo]::InvariantCulture)
        }
        Write-Host 'Scanner Top 1 LIVE | 4 HOLD -> 1 of 25 | Auto OFF at startup'
    }
    $modelLabel = if ($AstraDefault) { 'Astra requested | Paused | requires flat account + catalog' } else { 'Full DeepSeek' }
    Write-Host "$modelLabel | LIVE REAL | Auto OFF | PAYG, no monetary cap | market evidence to ViLao | http://127.0.0.1:8795/ | Ctrl+C to stop"
} else {
    Write-Host 'Full DeepSeek | REAL READ-ONLY | PAYG, no monetary cap | http://127.0.0.1:8795/ | Ctrl+C to stop'
}
while ($true) {
    if ($Live) { $vars['DESK_LAUNCH_ID'] = [guid]::NewGuid().ToString('N') }
    $child = [System.Diagnostics.Process]::Start($start)
    try {
        $child.WaitForExit()
        $code = $child.ExitCode
    } finally {
        if (-not $child.HasExited) { $child.Kill() }
        $child.Dispose()
    }
    if ($code -eq 0) { break }
    if (-not $Live -or $code -ne 75) { throw "Desk exited with code $code. See the message above." }
    # Only the just-exited process can request a handoff. The preload consumes it once.
    $nonce = $vars['DESK_LAUNCH_ID']
    $ticket = Join-Path $PSScriptRoot ".forex-desk\updates-v2\handoff-$nonce"
    $now = @(Get-Process -Name terminal64 -ErrorAction SilentlyContinue)
    if (-not (Test-Path -LiteralPath $ticket -PathType Leaf) -or $now.Count -ne 1 -or
        $now[0].Id -ne $terminal.Id -or $now[0].Path -ne $vars['MT5_TERMINAL_PATH'] -or
        -not $now[0].MainWindowHandle -or $now[0].MainWindowTitle -notmatch '^\s*(\d+)\s*[:\-]\s*(Exness-MT5Real\d+)\b' -or
        $Matches[1] -ne $vars['MT5_LOGIN'] -or $Matches[2] -ne $vars['MT5_SERVER'] -or
        [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 8795) {
        throw 'Desk restart refused. Check terminal, account, port and release.'
    }
    $vars['DESK_RESTART_FROM'] = $nonce
    Write-Host 'Desk V2 | Restart confirmed | Paused | Auto OFF'
}
