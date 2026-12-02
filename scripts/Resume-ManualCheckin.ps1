[CmdletBinding()]
param([switch]$Json, [switch]$ReadyOnly, [ValidateRange(0,60)][int]$WaitSeconds = 30)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
$statePath = Join-Path $root 'tmp\manual-session.json'
function Write-ContinuationStatus([string]$Status, [string]$Reason, [string]$Message, [int]$PendingCount, [bool]$CompletionConfirmed = $false) {
    $result = [pscustomobject]@{ state = $Status; reason = $Reason; message = $Message
        retryable = $Status -in @('busy', 'observation_unavailable'); retryAfterSeconds = 5; completionConfirmed = $CompletionConfirmed
        processedCount = 0; completedCount = 0; unresolvedCount = $PendingCount }
    if ($Json) { $result | ConvertTo-Json -Compress } else { Write-Output $Message }
}
function Get-ContinuationCheckpoint([string]$ExpectedMarker, [int]$PendingCount = 1) {
    try {
        $current = [System.IO.File]::ReadAllText($statePath) | ConvertFrom-Json
    } catch {
        if (Test-Path -LiteralPath $statePath) {
            return [pscustomobject]@{ state='observation_unavailable'; reason='session_state_unreadable'
                message='暂时无法读取项目会话，保留窗口和记录。'; pending=[Math]::Max(1,$PendingCount); completed=$false }
        }
        $confirmed = $false
        if ($ExpectedMarker) {
            try {
                $history = [System.IO.File]::ReadAllText((Join-Path $root 'tmp\manual-session-history.json')) | ConvertFrom-Json
                $closed = @($history.sessions | Where-Object { [string]$_.identity -ceq $ExpectedMarker })
                $confirmed = $history.schemaVersion -eq 1 -and $closed.Count -eq 1 `
                    -and $closed[0].state -eq 'closed' -and $closed[0].closeReason -eq 'completed' `
                    -and $closed[0].completionConfirmed -eq $true -and $closed[0].handledConfirmed -eq $true `
                    -and @($closed[0].targets).Count -gt 0 `
                    -and @($closed[0].targets | Where-Object { $_.status -notin @('signed','already_signed','not_available') }).Count -eq 0
            } catch { $confirmed = $false }
        }
        return [pscustomobject]@{ state='session_closed'; reason=$(if($confirmed){'session_completed'}else{'session_not_active'})
            message=$(if($confirmed){'原项目会话已确认完成并正常关闭，无需重复接续。'}else{'原同页会话已结束，无需重复接续。'})
            pending=0; completed=$confirmed }
    }
    if ($ExpectedMarker -and [string]$current.launchMarker -cne $ExpectedMarker) {
        return [pscustomobject]@{ state='session_changed'; reason='session_identity_changed'
            message='原同页会话已改变，本次不操作新窗口。'; pending=[Math]::Max(1,$PendingCount); completed=$false }
    }
    return [pscustomobject]@{ state='active'; session=$current }
}
function Write-ContinuationCheckpoint($Checkpoint) {
    Write-ContinuationStatus $Checkpoint.state $Checkpoint.reason $Checkpoint.message $Checkpoint.pending $Checkpoint.completed
}
function Test-ContinuationBrowserUnchanged($Current, $Previous) {
    foreach ($field in @('pid','nativeDebugPort','processStartedAt','launchMarker','mode','windowReady','controlledCheckin')) {
        if ([string]$Current.$field -cne [string]$Previous.$field) { return $false }
    }
    return $true
}
$checkpoint = Get-ContinuationCheckpoint ''
if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
$state = $checkpoint.session
if ([string]$state.launchMarker -notmatch '^[a-f0-9]{32}$') { throw '项目会话标识无效，保留窗口。' }
$sessionMarker = [string]$state.launchMarker
$continuationMutex = [System.Threading.Mutex]::new($false, "Local\CheckinManualContinue_$sessionMarker")
$continuationOwned = $false
$mutexName = if ($config.runMutexName) { [string]$config.runMutexName } else { 'Local\CodexBookmarkCheckinRun' }
$mutex = [System.Threading.Mutex]::new($false, $mutexName)
$owned = $false
try {
    $deadline = [datetime]::UtcNow.AddSeconds($(if ($ReadyOnly) { 0 } else { $WaitSeconds }))
    $remainingMs = { [int][Math]::Max(0, ($deadline - [datetime]::UtcNow).TotalMilliseconds) }
    try { $continuationOwned = $continuationMutex.WaitOne((& $remainingMs)) }
    catch [System.Threading.AbandonedMutexException] { $continuationOwned = $true }
    if (-not $continuationOwned) {
        Write-ContinuationStatus 'busy' 'manual_continuation_busy' '当前窗口正在由另一接续步骤处理，保留窗口并稍后继续。' ([int]$state.targetCount)
        return
    }
    try { $owned = $mutex.WaitOne((& $remainingMs)) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) {
        Write-ContinuationStatus 'busy' 'run_busy' '其他项目步骤正占用运行锁，保留窗口并稍后继续。' ([int]$state.targetCount)
        return
    }
    $checkpoint = Get-ContinuationCheckpoint $sessionMarker ([int]$state.targetCount)
    if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
    $state = $checkpoint.session
    if ($state.mode -ne 'native' -or $state.controlledCheckin -ne $true -or $state.windowReady -ne $true) {
        throw '当前窗口不是受控同页接续会话。'
    }
    $port = [int]$state.nativeDebugPort
    if ($port -lt 1024 -or $port -gt 65535) { throw '项目调试端口记录无效。' }
    $queryFailed = $false
    try { $sessionBrowsers = @(Get-CheckinManualSessionBrowserProcesses -Config $config -ProfilePath ([string]$config.automationUserDataDir) -State $state) }
    catch { $queryFailed = $true; $sessionBrowsers = @() }
    # Closing the browser is independent of this continuation's run lock.
    # Re-read its identity after process inventory before reporting a mismatch.
    $checkpoint = Get-ContinuationCheckpoint $sessionMarker ([int]$state.targetCount)
    if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
    if (-not (Test-ContinuationBrowserUnchanged $checkpoint.session $state)) {
        Write-ContinuationStatus 'session_changed' 'session_identity_changed' '项目浏览器记录已改变，本次不连接变化后的窗口。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    if ($queryFailed) {
        Write-ContinuationStatus 'observation_unavailable' 'process_query_failed' '暂时无法查询项目浏览器进程，保留窗口和会话记录。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    $owner = @($sessionBrowsers | Where-Object {
        [string]$_.CommandLine -match "(?:^|\s)--remote-debugging-port=$port(?:\s|$)" `
            -and [string]$_.CommandLine -match '--remote-debugging-address=127\.0\.0\.1(?:\s|$)'
    })
    if ($owner.Count -ne 1 -or [int]$owner[0].ProcessId -ne [int]$state.pid) {
        $missing = $sessionBrowsers.Count -eq 0
        $reason = if ($missing) { 'browser_not_found' } else { 'browser_identity_mismatch' }
        $message = if ($missing) { '尚未找到原项目浏览器，保留会话记录并等待关闭状态同步。' } else { '项目浏览器与调试端口身份不匹配，拒绝连接并保留记录。' }
        Write-ContinuationStatus $(if($missing){'observation_unavailable'}else{'identity_mismatch'}) $reason $message ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    try { $process = Get-Process -Id ([int]$state.pid) -ErrorAction Stop }
    catch {
        $checkpoint = Get-ContinuationCheckpoint $sessionMarker ([int]$state.targetCount)
        if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
        Write-ContinuationStatus 'observation_unavailable' 'process_query_failed' '暂时无法读取原项目浏览器进程，保留窗口和会话记录。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    if (-not (Test-CheckinProcessStartIdentity -Process $process -RecordedStart (ConvertTo-CheckinUtcDateTime $state.processStartedAt) -ToleranceSeconds 2)) {
        Write-ContinuationStatus 'identity_mismatch' 'process_identity_mismatch' '项目浏览器进程身份已改变，拒绝连接并保留记录。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    $checkpoint = Get-ContinuationCheckpoint $sessionMarker ([int]$state.targetCount)
    if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
    if (-not (Test-ContinuationBrowserUnchanged $checkpoint.session $state)) {
        Write-ContinuationStatus 'session_changed' 'session_identity_changed' '项目浏览器记录已改变，本次不连接变化后的窗口。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    $continuationArguments = @((Join-Path $root 'src\manual-native-continuation.mjs'), '--continue')
    if ($ReadyOnly) { $continuationArguments += '--ready-only' }
    try {
        $raw = @(& (Resolve-CheckinNode $config) @continuationArguments)
        if ($LASTEXITCODE -ne 0) { throw 'Continuation helper failed' }
        $result = ($raw -join [Environment]::NewLine) | ConvertFrom-Json
        if ($null -eq $result -or $null -eq $result.unresolvedCount) { throw 'Invalid continuation result' }
    } catch {
        $checkpoint = Get-ContinuationCheckpoint $sessionMarker ([int]$state.targetCount)
        if ($checkpoint.state -ne 'active') { Write-ContinuationCheckpoint $checkpoint; return }
        Write-ContinuationStatus 'observation_unavailable' 'continuation_helper_failed' '同页接续暂未取得有效结果，保留窗口和提交保护。' ([Math]::Max(1,[int]$state.targetCount))
        return
    }
    $result | Add-Member -NotePropertyName state -NotePropertyValue 'continued' -Force
    if ($Json) { $result | ConvertTo-Json -Compress }
    else { Write-Output "同页接续：确认完成 $($result.completedCount) 个，仍待处理 $($result.unresolvedCount) 个；未完成页面保留。" }
}
finally {
    if ($owned) { [void]$mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($continuationOwned) { [void]$continuationMutex.ReleaseMutex() }
    $continuationMutex.Dispose()
}
