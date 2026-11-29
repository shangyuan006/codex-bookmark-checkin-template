[CmdletBinding()]
param([switch]$SkipPendingAccountVerification)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
if (Test-Path -LiteralPath (Join-Path $root 'tmp/manual-session.json')) {
    throw '人工窗口处于活动状态，拒绝清理其浏览器。'
}
$config = Get-Content -Raw -LiteralPath (Join-Path $root 'config/config.json') | ConvertFrom-Json
$targets = @(Get-CheckinAutomationBrowserProcesses $config)
$ids = @($targets.ProcessId)
foreach ($target in @($targets | Where-Object { $ids -notcontains $_.ParentProcessId })) {
    $process = Get-Process -Id $target.ProcessId -ErrorAction SilentlyContinue
    if ($process) { [void]$process.CloseMainWindow() }
}
$deadline = (Get-Date).AddSeconds(15)
while (@(Get-CheckinAutomationBrowserProcesses $config).Count -gt 0 -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
}
if (@(Get-CheckinAutomationBrowserProcesses $config).Count -gt 0) {
    throw '登录恢复浏览器未能正常保存并退出，停止后续自动恢复。'
}
$lockPath = Join-Path $root 'tmp/run.lock'
if (Test-Path -LiteralPath $lockPath) {
    $lease = Get-Content -Raw -LiteralPath $lockPath | ConvertFrom-Json
    if ($lease.cleanupRequired -eq $true) {
        $owner = Get-Process -Id ([int]$lease.pid) -ErrorAction SilentlyContinue
        if ($owner -and [Math]::Abs(($owner.StartTime.ToUniversalTime() - ([datetime]$lease.processStartedAt).ToUniversalTime()).TotalSeconds) -lt 5) {
            throw '复核进程仍在退出，请稍后重试清理。'
        }
        $guardPath = "$lockPath.guard"
        New-Item -ItemType Directory -Path $guardPath -ErrorAction Stop | Out-Null
        try {
            $current = Get-Content -Raw -LiteralPath $lockPath | ConvertFrom-Json
            if ($current.cleanupRequired -eq $true -and $current.nonce -ceq $lease.nonce -and $current.pid -eq $lease.pid) {
                Remove-Item -LiteralPath $lockPath -Force
            }
        } finally { Remove-Item -LiteralPath $guardPath -Force }
    }
}
$pendingAccountScript = Join-Path $PSScriptRoot 'Invoke-PendingAccountVerification.ps1'
if (-not $SkipPendingAccountVerification -and (Test-Path -LiteralPath $pendingAccountScript)) { & $pendingAccountScript }
