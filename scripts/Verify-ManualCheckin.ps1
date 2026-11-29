[CmdletBinding()]
param(
    [Parameter(Mandatory)][string[]]$Origins,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$ResumeManualSessionId
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
. (Join-Path $PSScriptRoot 'ManualVerification.ps1')
$config = Get-Content -Raw -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
$mutexName = if ($config.runMutexName) { [string]$config.runMutexName } else { 'Local\CodexBookmarkCheckinRun' }
$mutex = [System.Threading.Mutex]::new($false, $mutexName)
$owned = $false
try {
    try { $owned = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned -or (Test-Path -LiteralPath (Join-Path $root 'tmp\manual-session.json')) `
        -or (Test-ManualHandoffLaunchActive -Path (Join-Path $root 'tmp\manual-handoff-launch.json'))) {
        throw '人工会话或其他任务仍在运行，未启动只读复核。'
    }
    & (Resolve-CheckinNode $config) (Join-Path $root 'src\manual-post-close-verification.mjs') `
        $root $ResumeManualSessionId ($Origins -join ',')
    if ($LASTEXITCODE -ne 0) { throw '只读复核未完成，目标仍保留在人工队列。' }
}
finally {
    if ($owned) { $mutex.ReleaseMutex() | Out-Null }
    $mutex.Dispose()
}
