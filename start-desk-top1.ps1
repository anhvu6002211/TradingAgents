# Zero-commission account profile only. No change to Auto startup or spread checks.
[CmdletBinding()]
param([switch]$LiveLimits, [string[]]$FullModels = @())
$ErrorActionPreference = 'Stop'
Write-Host 'Desk 8795 REAL | EUR + GBP + XAU + BTC | Top 1 of 25 | Commission 0; spread and AI costs still apply | Auto OFF'
& (Join-Path $PSScriptRoot 'start-deepseek-real.ps1') -Live -CostsPerLotVnc 0 -ScannerTop1 -ScannerCostsPerLotVnc 0 -LiveLimits:$LiveLimits -FullModels $FullModels
