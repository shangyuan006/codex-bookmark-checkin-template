[CmdletBinding()]
param(
    [switch]$Abandon,
    [switch]$SaveOnly,
    [string[]]$Origins = @(),
    [int[]]$Selection = @()
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'ManualAbandonment.ps1')
$signalPath = Join-Path $root 'tmp\close-manual-session.signal'
$statePath = Join-Path $root 'tmp\manual-session.json'
$verificationPath = Join-Path $root 'tmp\manual-verification.json'
$handoffPath = Join-Path $root 'tmp\manual-handoff.json'
$abandonPath = Join-Path $root 'tmp\manual-abandon.json'
$navigationExtensionPath = Join-Path $root 'tmp\manual-precheckin-extension'
$postCloseVerificationAttempted = $false

function Write-ManualSessionClosure([string]$Reason) {
    $helper = Join-Path $root 'src\manual-session-lifecycle.mjs'
    if (-not (Test-Path -LiteralPath $helper)) { return }
    . (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
    $closureConfig = Get-Content -Raw -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
    & (Resolve-CheckinNode $closureConfig) $helper $Reason
    if ($LASTEXITCODE -ne 0) { throw '窗口已关闭，但关闭原因尚未落盘；保留会话记录。' }
}

function Remove-ManualNavigationExtension {
    $tmpRoot = [System.IO.Path]::GetFullPath((Join-Path $root 'tmp'))
    $extensionRoot = [System.IO.Path]::GetFullPath($navigationExtensionPath)
    if (-not $extensionRoot.StartsWith(
        $tmpRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar,
        [System.StringComparison]::OrdinalIgnoreCase
    )) {
        throw '手动签到前导航目录越出 tmp 边界。'
    }
    if (Test-Path -LiteralPath $extensionRoot) {
        $item = Get-Item -LiteralPath $extensionRoot -Force
        if (-not $item.PSIsContainer `
            -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw '拒绝删除不安全的手动签到前导航目录。'
        }
        Remove-Item -LiteralPath $extensionRoot -Recurse -Force
    }
}

if (-not $Abandon -and ($Origins.Count -gt 0 -or $Selection.Count -gt 0)) {
    throw 'Origins 和 Selection 只能与 -Abandon 一起使用。'
}
if ($Origins.Count -gt 0 -and $Selection.Count -gt 0) {
    throw 'Origins 和 Selection 不能同时使用。'
}

function Clear-ManualContinuationState {
    Remove-Item -LiteralPath $verificationPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $handoffPath -Force -ErrorAction SilentlyContinue
}

function Write-ManualAbandonment($Targets) {
    [void](Write-TodayManualAbandonment -Path $abandonPath -Targets @($Targets))
    if (Test-Path -LiteralPath (Join-Path $root 'logs\latest.json')) {
        . (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
        $abandonConfig = Get-Content -Raw -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
        Sync-TodayAbandonmentReport -Root $root -Node (Resolve-CheckinNode $abandonConfig)
    }
}

function Resolve-ManualAbandonmentSelection($Targets) {
    $allTargets = @($Targets)
    if ($Origins.Count -eq 0 -and $Selection.Count -eq 0) {
        return [pscustomobject]@{ Abandoned = $allTargets; Remaining = @() }
    }
    if ($allTargets.Count -eq 0) { throw '当前手动会话没有可供选择的站点。' }

    $selectedIndexes = @{}
    foreach ($number in @($Selection)) {
        if ($number -lt 1 -or $number -gt $allTargets.Count) {
            throw "Selection 序号 $number 超出当前手动会话范围 1-$($allTargets.Count)。"
        }
        $selectedIndexes[$number - 1] = $true
    }

    $selectedOrigins = @{}
    foreach ($rawOrigin in @($Origins)) {
        $origin = ConvertTo-ManualAbandonmentOrigin $rawOrigin
        if (-not $origin) { throw "无效的放弃 origin：$rawOrigin" }
        $selectedOrigins[$origin] = $true
    }
    foreach ($origin in @($selectedOrigins.Keys)) {
        $present = @($allTargets | Where-Object {
            (ConvertTo-ManualAbandonmentOrigin $_.origin) -eq $origin
        }).Count -gt 0
        if (-not $present) { throw "放弃 origin 不在当前手动会话中：$origin" }
    }

    $abandoned = @()
    $remaining = @()
    for ($index = 0; $index -lt $allTargets.Count; $index++) {
        $target = $allTargets[$index]
        $origin = ConvertTo-ManualAbandonmentOrigin $target.origin
        $selected = $selectedIndexes.ContainsKey($index) `
            -or ($origin -and $selectedOrigins.ContainsKey($origin))
        if ($selected) { $abandoned += $target } else { $remaining += $target }
    }
    if ($abandoned.Count -eq 0) { throw '没有选中任何当前手动会话站点。' }
    return [pscustomobject]@{ Abandoned = @($abandoned); Remaining = @($remaining) }
}

function Get-ManualVerificationTargets($SessionState) {
    $resolved = @()
    foreach ($item in @($SessionState.targets)) {
        $uri = try { [uri]([string]$item.origin) } catch { $null }
        if (-not $uri -or $uri.Scheme -notin @('http', 'https') -or -not $uri.Host -or $uri.UserInfo) {
            return @()
        }
        $resolved += [ordered]@{
            origin = "$($uri.Scheme)://$($uri.Authority)"
            previousStatus = [string]$item.previousStatus
            loginRecoveryRequired = $item.loginRecoveryRequired -eq $true
            verificationStatus = 'pending_verification'
        }
    }
    return @($resolved)
}

function Write-ManualVerification($SessionState, $VerificationTargets) {
    $abandonedOrigins = Get-TodayAbandonedOrigins -Path $abandonPath
    $VerificationTargets = @($VerificationTargets | Where-Object {
        $origin = ConvertTo-ManualAbandonmentOrigin $_.origin
        -not $origin -or -not $abandonedOrigins.ContainsKey($origin)
    })
    if ($VerificationTargets.Count -eq 0) { return }
    $retainedTargets = @()
    if (Test-Path -LiteralPath $verificationPath) {
        $existing = Get-Content -Raw -Encoding UTF8 -LiteralPath $verificationPath | ConvertFrom-Json
        $sourceDay = ([string]$SessionState.sourceRunId -split '-', 2)[0]
        if ($sourceDay -match '^\d{8}$' -and [string]$existing.sourceRunId -like "$sourceDay-*" `
            -and [string]$existing.state -eq 'pending_verification' -and $existing.authoritativeEvidenceRequired -eq $true) {
            $retainedTargets = @($existing.targets | Where-Object {
                $_.origin -notin @($VerificationTargets.origin) -and -not $abandonedOrigins.ContainsKey([string]$_.origin)
            } | ForEach-Object {
                if (-not $_.PSObject.Properties['manualSessionId']) {
                    $_ | Add-Member -NotePropertyName manualSessionId -NotePropertyValue ([string]$existing.manualSessionId)
                }
                $_
            })
        }
    }
    $closedAt = (Get-Date).ToUniversalTime().ToString('o')
    $verification = [ordered]@{
        schemaVersion = 1
        state = 'pending_verification'
        createdAt = $closedAt
        manualSessionStartedAt = [string]$SessionState.startedAt
        manualSessionClosedAt = $closedAt
        manualSessionId = [string]$SessionState.launchMarker
        sourceRunId = $SessionState.sourceRunId
        sourceFinishedAt = $SessionState.sourceFinishedAt
        selectionMode = [string]$SessionState.selectionMode
        bookmarkPlanGeneratedAt = $SessionState.bookmarkPlanGeneratedAt
        bookmarkLastModifiedAt = $SessionState.bookmarkLastModifiedAt
        successInferredFromManualInteraction = $false
        authoritativeEvidenceRequired = $true
        targets = @($VerificationTargets) + $retainedTargets
    }
    [System.IO.Directory]::CreateDirectory((Split-Path -Parent $verificationPath)) | Out-Null
    $temporaryPath = "$verificationPath.$PID.tmp"
    [System.IO.File]::WriteAllText(
        $temporaryPath,
        ($verification | ConvertTo-Json -Depth 6),
        [System.Text.UTF8Encoding]::new($false)
    )
    Move-Item -LiteralPath $temporaryPath -Destination $verificationPath -Force
}

function Update-ManualHandoffForContinuation($SessionTargets) {
    if (-not (Test-Path -LiteralPath $handoffPath)) { return }
    $handoff = try { Get-Content -Raw -Encoding UTF8 -LiteralPath $handoffPath | ConvertFrom-Json } catch { $null }
    if (-not $handoff -or [string]$handoff.state -ne 'awaiting_manual_handoff') {
        Remove-Item -LiteralPath $handoffPath -Force -ErrorAction SilentlyContinue
        return
    }

    $sessionOrigins = @{}
    foreach ($target in @($SessionTargets)) {
        $origin = ConvertTo-ManualAbandonmentOrigin $target.origin
        if ($origin) { $sessionOrigins[$origin] = $true }
    }
    $remaining = @($handoff.targets | Where-Object {
        $origin = ConvertTo-ManualAbandonmentOrigin $_.origin
        -not $origin -or -not $sessionOrigins.ContainsKey($origin)
    })
    if ($remaining.Count -eq 0) {
        Remove-Item -LiteralPath $handoffPath -Force -ErrorAction SilentlyContinue
        return
    }

    $handoff.targets = @($remaining)
    if ($null -ne $handoff.PSObject.Properties['targetCount']) {
        $handoff.targetCount = $remaining.Count
    }
    $temporaryPath = "$handoffPath.$PID.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [System.IO.File]::WriteAllText(
            $temporaryPath,
            ($handoff | ConvertTo-Json -Depth 8),
            [System.Text.UTF8Encoding]::new($false)
        )
        Move-Item -LiteralPath $temporaryPath -Destination $handoffPath -Force
    }
    finally {
        if (Test-Path -LiteralPath $temporaryPath) {
            Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Set-ManualAbandonmentContinuation($SessionState, $VerificationTargets) {
    $split = Resolve-ManualAbandonmentSelection $VerificationTargets
    Write-ManualAbandonment $split.Abandoned
    Update-ManualHandoffForContinuation $VerificationTargets
    if (@($split.Remaining).Count -gt 0) {
        Write-ManualVerification $SessionState $split.Remaining
    }
    return $split
}

try {
if (-not (Test-Path -LiteralPath $statePath)) {
    if ($Abandon -and ($Origins.Count -gt 0 -or $Selection.Count -gt 0)) {
        throw '没有正在运行的手动登录会话，无法解析部分放弃目标。'
    }
    if ($Abandon) { Clear-ManualContinuationState }
    Remove-ManualNavigationExtension
    Write-Output '没有正在运行的手动登录会话。'
    return
}

$state = try { Get-Content -Raw -Encoding UTF8 -LiteralPath $statePath | ConvertFrom-Json } catch { $null }
if ($state -and [string]$state.mode -eq 'live_checkin') {
    . (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
    $livePid = 0
    if (-not [int]::TryParse([string]$state.pid, [ref]$livePid) -or $livePid -le 0 `
        -or [string]$state.sessionId -notmatch '^[a-f0-9]{32}$') { throw '同页会话身份无效，保留状态。' }
    $liveProcess = Get-Process -Id $livePid -ErrorAction SilentlyContinue
    if ($liveProcess -and ($liveProcess.ProcessName -ne 'node' -or -not (Test-CheckinProcessStartIdentity `
        -Process $liveProcess -RecordedStart (ConvertTo-CheckinUtcDateTime $state.processStartedAt) -ToleranceSeconds 2))) {
        throw '同页会话进程身份不匹配，拒绝关闭。'
    }
    $verificationTargets = @(Get-ManualVerificationTargets $state)
    if ($Abandon) { $null = Set-ManualAbandonmentContinuation $state $verificationTargets }
    if ($liveProcess) {
        [System.IO.File]::WriteAllText($signalPath, (@{
            sessionId = [string]$state.sessionId; command = 'close'; reason = $(if ($Abandon) { 'abandoned' } else { 'user_requested' })
        } | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
        if (-not $liveProcess.WaitForExit(20000)) {
            throw '同页窗口尚未完成关闭；保留会话记录，请稍后复核，勿重复启动。'
        }
    }
    if (Test-Path -LiteralPath $statePath) {
        $config = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
        if (@(Get-CheckinAutomationBrowserProcesses $config).Count -gt 0) {
            throw '同页辅助进程已退出，但项目浏览器仍存在；保留状态以防重复打开。'
        }
        if (-not $Abandon -and $verificationTargets.Count -gt 0) { Write-ManualVerification $state $verificationTargets }
        Write-ManualSessionClosure $(if ($Abandon) { 'abandoned' } elseif ($liveProcess) { 'user_requested' } else { 'external_close' })
        Remove-Item -LiteralPath $statePath -Force
    }
    Remove-Item -LiteralPath $signalPath -Force -ErrorAction SilentlyContinue
    Write-Output '同页窗口已关闭；关闭动作不作为签到成功证据。'
    return
}
if ($state -and [string]$state.mode -eq 'native') {
    . (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
    $config = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
    $targets = @(Get-CheckinManualSessionBrowserProcesses -Config $config -ProfilePath ([string]$config.automationUserDataDir) -State $state)
    $trackedPid = 0
    $validPid = [int]::TryParse([string]$state.pid, [ref]$trackedPid) -and $trackedPid -gt 0
    $trackedProcessInfo = if ($validPid) {
        @($targets | Where-Object { [int]$_.ProcessId -eq $trackedPid } | Select-Object -First 1)[0]
    }
    else { $null }
    $rebound = $false
    if (-not $trackedProcessInfo -and $targets.Count -eq 1) {
        $trackedProcessInfo = $targets[0]
        $trackedPid = [int]$trackedProcessInfo.ProcessId
        $rebound = $true
    }
    $trackedProcess = if ($trackedProcessInfo) {
        Get-Process -Id $trackedPid -ErrorAction SilentlyContinue
    }
    else { $null }

    $recordedStartValue = if ($state.processStartedAt) { $state.processStartedAt } else { $state.startedAt }
    $startToleranceSeconds = if ($state.processStartedAt) { 2 } else { 30 }
    $recordedStart = ConvertTo-CheckinUtcDateTime $recordedStartValue
    $profileMatches = try {
        $recordedProfile = [System.IO.Path]::GetFullPath([string]$state.profile)
        $configuredProfile = [System.IO.Path]::GetFullPath([string]$config.automationUserDataDir)
        [string]::Equals($recordedProfile, $configuredProfile, [System.StringComparison]::OrdinalIgnoreCase)
    }
    catch { $false }
    $recordMatches = $profileMatches -and $null -ne $recordedStart
    $identityMatches = $recordMatches -and $trackedProcess
    if ($identityMatches -and -not $rebound) {
        $identityMatches = Test-CheckinProcessStartIdentity `
            -Process $trackedProcess `
            -RecordedStart $recordedStart `
            -ToleranceSeconds $startToleranceSeconds
    }
    if ($rebound) { $identityMatches = [bool]$trackedProcess }

    $verificationTargets = @(Get-ManualVerificationTargets $state)
    $recordedTargetCount = 0
    $hasRecordedTargetCount = [int]::TryParse([string]$state.targetCount, [ref]$recordedTargetCount)
    $canCreateVerification = [int]$state.schemaVersion -ge 2 `
        -and $recordMatches `
        -and $verificationTargets.Count -gt 0 `
        -and $hasRecordedTargetCount `
        -and $verificationTargets.Count -eq $recordedTargetCount
    if ($Abandon -and ($Origins.Count -gt 0 -or $Selection.Count -gt 0) -and -not $canCreateVerification) {
        throw '当前手动会话缺少完整目标元数据，无法安全执行部分放弃。'
    }

    if (-not $trackedProcess -and $targets.Count -eq 0 -and $canCreateVerification) {
        if ($Abandon) {
            $abandonment = Set-ManualAbandonmentContinuation $state $verificationTargets
        }
        else {
            Write-ManualVerification $state $verificationTargets
            Update-ManualHandoffForContinuation $verificationTargets
        }
        Write-ManualSessionClosure $(if ($Abandon) { 'abandoned' } else { 'external_close' })
        Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $signalPath -Force -ErrorAction SilentlyContinue
        Remove-ManualNavigationExtension
        if ($Abandon) {
            Write-Output "手动窗口已关闭；今日放弃 $(@($abandonment.Abandoned).Count) 个，保留 $(@($abandonment.Remaining).Count) 个等待权威复核。"
        }
        else {
            Write-Output "手动窗口已关闭；已记录 $($verificationTargets.Count) 个等待权威复核的站点。"
        }
        return
    }

    if (-not $identityMatches) {
        if ($targets.Count -gt 0) {
            throw '手动登录窗口仍在运行，但无法安全识别其会话进程；为避免误关其他 Edge，保留状态记录。'
        }
        Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $signalPath -Force -ErrorAction SilentlyContinue
        Remove-ManualNavigationExtension
        Write-Output '手动登录记录已失效，已清理。'
        return
    }

    if ($state.controlledCheckin -eq $true -and -not $Abandon -and -not $SaveOnly) {
        $continuation = & (Join-Path $PSScriptRoot 'Resume-ManualCheckin.ps1') -ReadyOnly -Json | ConvertFrom-Json
        if ($continuation.state -in @('busy', 'session_closed', 'session_changed', 'observation_unavailable', 'identity_mismatch')) {
            Write-Output $continuation.message
            return
        }
        if ($continuation.unresolvedCount -gt 0) {
            Write-Output '同页接续尚未确认完成，窗口已保留；请处理当前验证，或明确使用 -SaveOnly 保存关闭。'
            return
        }
    }

    $closeTargets = @($targets | ForEach-Object {
        Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue
    } | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($closeTargets.Count -eq 0) { $closeTargets = @($trackedProcess) }
    foreach ($closeTarget in $closeTargets) { [void]$closeTarget.CloseMainWindow() }

    $deadline = (Get-Date).AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 500
        $remaining = @(Get-CheckinManualSessionBrowserProcesses -Config $config -ProfilePath ([string]$config.automationUserDataDir) -State $state)
    } while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline)
    if ($remaining.Count -gt 0) { throw '原生手动登录窗口未能正常退出，请手动关闭后重试。' }

    if ($Abandon) {
        $abandonment = Set-ManualAbandonmentContinuation $state $verificationTargets
    }
    elseif ($canCreateVerification) {
        Write-ManualVerification $state $verificationTargets
        Update-ManualHandoffForContinuation $verificationTargets
    }
    Write-ManualSessionClosure $(if ($Abandon) { 'abandoned' } else { 'user_requested' })
    Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $signalPath -Force -ErrorAction SilentlyContinue
    Remove-ManualNavigationExtension
    if ($Abandon) {
        Write-Output "机器人专用浏览器已保存会话并正常关闭；今日放弃 $(@($abandonment.Abandoned).Count) 个，保留 $(@($abandonment.Remaining).Count) 个等待权威复核。"
    }
    elseif ($canCreateVerification) {
        Write-Output "机器人专用浏览器已保存会话并正常关闭；已记录 $($verificationTargets.Count) 个等待权威复核的站点。"
        if (-not $SaveOnly -and $state.controlledCheckin -ne $true -and [string]$state.launchMarker -cmatch '^[a-f0-9]{32}$') {
            . (Join-Path $PSScriptRoot 'ManualVerification.ps1')
            $todayAbandoned = Get-TodayAbandonedOrigins -Path $abandonPath
            $loginOrigins = @($verificationTargets | Where-Object {
                (Test-ManualLoginContinuationTarget $_) -and -not $todayAbandoned.ContainsKey($_.origin)
            } | ForEach-Object { $_.origin } | Sort-Object -Unique)
            $readOnlyOrigins = @($verificationTargets | Where-Object {
                -not (Test-ManualLoginContinuationTarget $_) -and -not $todayAbandoned.ContainsKey($_.origin) `
                    -and -not $config.reauthCheckinRules.([string]$_.origin)
            } | ForEach-Object { $_.origin } | Sort-Object -Unique)
            $postCloseVerificationAttempted = $loginOrigins.Count -gt 0 -or $readOnlyOrigins.Count -gt 0
            if ($loginOrigins.Count -gt 0) {
                try {
                    & (Join-Path $PSScriptRoot 'Run-Checkin.ps1') -Origins $loginOrigins -Attempts 1 `
                        -SuppressReport -ResumeManualSessionId ([string]$state.launchMarker)
                    if ($LASTEXITCODE -ne 0) { Write-Warning '定向续跑未全部确认：未完成站点仍待复核。' }
                }
                catch {
                    $postCloseVerificationAttempted = $false
                    Write-Warning '定向续跑未能启动：已保存登录状态，未完成站点仍待复核。'
                }
            }
            if ($readOnlyOrigins.Count -gt 0) {
                try {
                    & (Join-Path $PSScriptRoot 'Verify-ManualCheckin.ps1') -Origins $readOnlyOrigins `
                        -ResumeManualSessionId ([string]$state.launchMarker)
                }
                catch {
                    $postCloseVerificationAttempted = $false
                    Write-Warning '人工关闭后的只读复核未完成，未完成站点仍待复核。'
                }
            }
        }
    }
    else {
        Write-Output '机器人专用浏览器已保存会话并正常关闭；旧版会话没有可用的定向复核元数据。'
    }
    return
}

if ($Abandon) {
    $abandonTargets = @(Get-ManualVerificationTargets $state)
    if (($Origins.Count -gt 0 -or $Selection.Count -gt 0) -and $abandonTargets.Count -eq 0) {
        throw '旧版手动会话没有可用的目标元数据，无法安全执行部分放弃。'
    }
    $abandonment = Set-ManualAbandonmentContinuation $state $abandonTargets
}
[System.IO.File]::WriteAllText($signalPath, (Get-Date).ToString('o'), [System.Text.UTF8Encoding]::new($false))
if ($Abandon) {
    Write-Output "已请求旧版手动登录会话保存并正常关闭；今日放弃 $(@($abandonment.Abandoned).Count) 个，保留 $(@($abandonment.Remaining).Count) 个等待权威复核。"
}
else {
    Write-Output '已请求旧版手动登录会话保存并正常关闭。'
}
}
finally {
    $pendingAccountScript = Join-Path $PSScriptRoot 'Invoke-PendingAccountVerification.ps1'
    if (-not (Test-Path -LiteralPath $statePath) -and (Test-Path -LiteralPath $pendingAccountScript)) {
        & $pendingAccountScript
    }
    if (-not (Test-Path -LiteralPath $statePath) -and $state) {
        $historyPath = Join-Path $root 'tmp\manual-session-history.json'
        $history = if (Test-Path -LiteralPath $historyPath) { Get-Content -Raw -LiteralPath $historyPath | ConvertFrom-Json } else { $null }
        $identity = if ($state.sessionId) { [string]$state.sessionId } else { [string]$state.launchMarker }
        $closure = @($history.sessions | Where-Object identity -CEQ $identity | Select-Object -Last 1)
        $continueScript = Join-Path $PSScriptRoot 'Continue-ManualHandoff.ps1'
        if ($closure.Count -eq 1 -and ([string]$closure[0].closeReason -in @('completed', 'abandoned') `
            -or ($postCloseVerificationAttempted -and [string]$closure[0].closeReason -eq 'user_requested')) `
            -and (Test-Path -LiteralPath $continueScript)) {
            & $continueScript
        }
    }
}
