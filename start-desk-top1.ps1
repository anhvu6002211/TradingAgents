# MARKET only. Supply verified conservative round-trip ceilings per lot in VNC.
[CmdletBinding()]
param([decimal]$CostsPerLotVnc, [decimal]$ScannerCostsPerLotVnc, [string[]]$FullModels = @(), [switch]$AstraDefault)
$ErrorActionPreference = 'Stop'
if (-not $PSBoundParameters.ContainsKey('CostsPerLotVnc') -or -not $PSBoundParameters.ContainsKey('ScannerCostsPerLotVnc')) {
    throw 'Confirm both primary and secondary fees first. Do not assume zero commission.'
}
Write-Host 'Desk 8795 REAL | EUR + GBP + XAU + BTC | Top 1 of 23 FX pairs | 1% per entry, 4% total | Auto OFF'
& (Join-Path $PSScriptRoot 'start-deepseek-real.ps1') -Live -Portfolio -CostsPerLotVnc $CostsPerLotVnc -ScannerTop1 -ScannerCostsPerLotVnc $ScannerCostsPerLotVnc -FullModels $FullModels -AstraDefault:$AstraDefault
