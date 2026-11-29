[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'PrivateRuntimePaths.ps1')
$config = Get-Content -Raw -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
Set-CheckinPrivatePermissions $root $config | ConvertTo-Json -Depth 5
