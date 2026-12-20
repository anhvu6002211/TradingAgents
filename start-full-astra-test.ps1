# Fixture only: never chain to start-desk.ps1 or desk-main.js.
[CmdletBinding()]
param([switch]$Smoke)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application).Source
$profileDir = Join-Path $PSScriptRoot '.forex-desk\profiles\full-astra-test'
$scriptPath = Join-Path $PSScriptRoot 'tools\full-astra-offline.mjs'
$build = Join-Path $PSScriptRoot '.forex-desk\full-astra-offline-build\forex\model-context.js'
if (-not (Test-Path -LiteralPath $build -PathType Leaf)) { throw 'Missing isolated build: node_modules\.bin\tsc.cmd -p tsconfig.build.json --outDir .forex-desk/full-astra-offline-build --noEmitOnError' }
# No inherited provider keys, MT5 identity, NODE_OPTIONS or launch hooks.
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $node
$start.WorkingDirectory = $PSScriptRoot
$start.UseShellExecute = $false
$start.EnvironmentVariables.Clear()
$start.EnvironmentVariables['SystemRoot'] = $env:SystemRoot
$start.EnvironmentVariables['MT5_TRADING_ENABLED'] = '0'
$start.EnvironmentVariables['NODE_DISABLE_COMPILE_CACHE'] = '1'
$start.Arguments = '--permission --allow-fs-read="' + $PSScriptRoot + '" '
if (-not $Smoke) { $start.Arguments += '--allow-fs-write="' + $profileDir + '" ' }
$start.Arguments += '"' + $scriptPath + '"'
if ($Smoke) { $start.Arguments += ' --smoke' }
$child = [System.Diagnostics.Process]::Start($start)
try { $child.WaitForExit(); if ($child.ExitCode -ne 0) { throw "Offline mock exited with code $($child.ExitCode)" } }
finally { if (-not $child.HasExited) { $child.Kill() }; $child.Dispose() }
