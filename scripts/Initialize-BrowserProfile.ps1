[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$SkipSavedLoginSync
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
. (Join-Path $PSScriptRoot 'PrivateRuntimePaths.ps1')
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
$browser = Resolve-CheckinBrowser $config
$sourceRoot = [System.IO.Path]::GetFullPath([string]$config.sourceUserDataDir)
$targetRoot = Resolve-CheckinPrivatePath $root ([string]$config.automationUserDataDir) -Profile
[void](Get-CheckinPrivatePaths $root $config)
if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot 'Local State'))) {
    throw "未找到 $($browser.DisplayName) Local State：$sourceRoot"
}
if (Test-Path -LiteralPath $targetRoot) {
    if (-not $Force) { throw '独立登录会话已存在。使用 -Force 时会先保留时间戳备份。' }
    $resolved = (Resolve-Path -LiteralPath $targetRoot).Path
    [void](Resolve-CheckinPrivatePath $root $resolved -Profile)
}
$browserExecutable = [string]$browser.Executable
if (-not (Test-Path -LiteralPath $browserExecutable)) { throw "未找到 $($browser.DisplayName)：$browserExecutable" }
[void](Set-CheckinPrivatePermissions $root $config)
if (Test-Path -LiteralPath $targetRoot) {
    Move-Item -LiteralPath $targetRoot -Destination "$targetRoot.backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
}

New-Item -ItemType Directory -Path (Join-Path $targetRoot 'Default') -Force | Out-Null
# Local State contains the browser's OS-protected encryption metadata. It stays in
# ignored local data and lets selectively copied saved-login rows remain usable.
Copy-Item -LiteralPath (Join-Path $sourceRoot 'Local State') -Destination (Join-Path $targetRoot 'Local State') -Force

$process = Start-Process -FilePath $browserExecutable -ArgumentList @(
    "--user-data-dir=$targetRoot", '--profile-directory=Default', '--headless=new',
    '--no-startup-window',
    '--no-first-run', '--no-default-browser-check',
    '--disable-features=OptimizationGuideOnDeviceModel'
) -WindowStyle Hidden -PassThru
try {
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $targetRoot 'Default\Login Data'))) {
        Start-Sleep -Milliseconds 500
    }
}
finally {
    Get-CheckinAutomationBrowserProcesses $config |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
}
if (-not (Test-Path -LiteralPath (Join-Path $targetRoot 'Default\Login Data'))) {
    throw "$($browser.DisplayName) 未能初始化独立配置。"
}

if (-not $SkipSavedLoginSync -and $config.syncBookmarkSavedLogins -ne $false) {
    & (Join-Path $PSScriptRoot 'Sync-ChromeSavedLogins.ps1')
}

[void](Set-CheckinPrivatePermissions $root $config)

Write-Output "独立登录会话已创建：$targetRoot"
Write-Output '未复制完整 Cookie 或浏览历史。需要 OAuth/人机验证时，请用 Open-ManualLogin.ps1 完成首次可见登录。'
