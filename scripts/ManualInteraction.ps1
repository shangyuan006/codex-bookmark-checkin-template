. (Join-Path $PSScriptRoot 'ManualVerification.ps1')

function Get-ManualPresenceDiagnosticMessage([string]$Reason) {
    switch ($Reason) {
        'extension_disabled' { return '临时页面观测扩展已禁用，请检查项目浏览器中的扩展开关和开发者模式。' }
        'developer_mode_disabled' { return '项目浏览器的开发者模式未开启，临时页面观测扩展尚未回报。' }
        'report_missing' { return '尚未收到临时扩展的页面回报，请检查扩展是否已加载并启用。' }
        'report_expired' { return '页面观测回报已过期，尚不能确认当前目标标签页。' }
        'report_session_mismatch' { return '页面观测回报属于其他会话，不能用于当前窗口。' }
        'report_scope_mismatch' { return '页面观测回报与当前目标范围不符。' }
        'report_invalid' { return '页面观测回报格式无效，尚不能确认目标标签页。' }
        'inventory_unavailable' { return '当前项目浏览器的页面清单不可用，窗口未被判定为关闭。' }
        'session_changed' { return '项目会话已改变，需要重新读取当前会话。' }
        'page_missing' { return '项目窗口仍在，但当前没有匹配的目标标签页。' }
        'page_ambiguous' { return '同一目标存在多个标签页，尚不能唯一确认接管页面。' }
        'window_closed' { return '当前项目窗口已关闭或对应浏览器进程已退出。' }
        'window_not_visible' { return '项目浏览器仍在运行，但没有可响应的可见窗口。' }
        default { return '页面观测暂不可用，不能据此认定项目窗口已关闭。' }
    }
}

function Wait-ManualPresenceAfterLaunch([string]$Node, [string]$Root, [string]$Kind, [string]$Identity,
    [int]$TimeoutMilliseconds = 8000) {
    $deadline = (Get-Date).AddMilliseconds($TimeoutMilliseconds)
    $observation = [pscustomobject]@{ counts = $null; reason = 'observation_unavailable' }
    do {
        try {
            $raw = @(& $Node (Join-Path $Root 'src\manual-target-presence.mjs') --inspect $Kind $Identity)
            if ($LASTEXITCODE -eq 0) { $observation = ($raw -join [Environment]::NewLine) | ConvertFrom-Json }
        } catch { $observation = [pscustomobject]@{ counts = $null; reason = 'observation_unavailable' } }
        if ($null -ne $observation.counts) {
            if (@($observation.counts | Where-Object { $_ -ne 1 }).Count -eq 0) { return $observation }
            $observation.reason = if (@($observation.counts | Where-Object { $_ -gt 1 }).Count -gt 0) { 'page_ambiguous' } else { 'page_missing' }
        }
        if ($observation.reason -in @('extension_disabled', 'developer_mode_disabled', 'session_changed')) { return $observation }
        if ((Get-Date) -ge $deadline) { return $observation }
        Start-Sleep -Milliseconds 500
    } while ($true)
}

function Get-ManualInteractionStatus($Report, [object[]]$Sessions, [string[]]$AbandonedOrigins = @(),
    [string]$ExpectedRequestId = '', [datetime]$Now = (Get-Date)) {
    $today = Get-ManualVerificationShanghaiDate $Now
    $results = if ([string]$Report.runId -like "$today-*") { @($Report.results) } else { @() }
    $ready = @()
    $resolved = @()
    $waiting = @()
    $unavailableDiagnostics = @()
    $identities = @()
    foreach ($session in @($Sessions)) {
        foreach ($target in @($session.targets)) {
            $origin = ConvertTo-ManualVerificationOrigin $target.origin
            if (-not $origin) { continue }
            $key = [string]$target.accountKey
            $match = @($results | Where-Object { [string]$_.origin -eq $origin })
            $result = if ($match.Count -eq 1) { $match[0] } else { $null }
            if ($key) { $result = @($result.accountResults | Where-Object { [string]$_.accountKey -eq $key } | Select-Object -First 1)[0] }
            $item = [ordered]@{ origin = $origin; accountKey = $key }
            $confirmed = $null -ne $result -and (Test-ManualVerificationResultTerminal $result $Now)
            if ([string]$result.status -in @('signed', 'already_signed')) {
                $leaves = if ($result.accountResults) { @($result.accountResults) } else { @($result) }
                $confirmed = $confirmed -and @($leaves | Where-Object {
                    $_.evidence.authoritative -ne $true -or $null -eq $_.evidence.binding
                }).Count -eq 0
            }
            if ($confirmed -or $origin -in $AbandonedOrigins) { $resolved += [pscustomobject]$item; continue }
            if ($session.visible -eq $true -and $target.targetPagePresent -eq $true -and [string]$session.identity -match '^[a-f0-9]{32}$') {
                $ready += [pscustomobject]$item
                $identities += "$($session.identity):${origin}:$key"
            } else {
                $waiting += [pscustomobject]$item
                $reason = if ($session.closed -eq $true -or $session.windowState -eq 'window_closed') { 'window_closed' }
                    elseif ($session.visible -ne $true) { 'window_not_visible' }
                    elseif ($target.presenceReason) { [string]$target.presenceReason } else { 'observation_unavailable' }
                if ($reason -notin @('extension_disabled', 'developer_mode_disabled', 'report_missing', 'report_expired',
                    'report_session_mismatch', 'report_scope_mismatch', 'report_invalid', 'inventory_unavailable',
                    'session_changed', 'page_missing', 'page_ambiguous', 'window_closed', 'window_not_visible')) { $reason = 'observation_unavailable' }
                $unavailableDiagnostics += [pscustomobject]@{ origin = $origin; accountKey = $key; reason = $reason
                    message = Get-ManualPresenceDiagnosticMessage $reason }
            }
        }
    }
    $requestId = $null
    if ($ready.Count -gt 0) {
        $hash = [System.Security.Cryptography.SHA256]::Create()
        try { $requestId = ([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes("$today|$((@($identities | Sort-Object -Unique)) -join '|')")))).Replace('-', '').ToLowerInvariant() }
        finally { $hash.Dispose() }
    }
    $expired = [bool]$ExpectedRequestId -and $ExpectedRequestId -cne $requestId
    return [pscustomobject]@{
        state = if ($ready.Count -gt 0) { 'ready' } elseif ($waiting.Count -gt 0) { 'window_unavailable' } else { 'no_action' }
        requestId = $requestId
        expired = $expired
        mayAskUser = $ready.Count -gt 0 -and -not $expired
        targets = @($ready)
        resolvedTargets = @($resolved)
        unavailableTargets = @($waiting)
        unavailableDiagnostics = @($unavailableDiagnostics)
        requestState = if ($expired -and $resolved.Count -gt 0 -and $waiting.Count -eq 0 -and $ready.Count -eq 0) { 'completed' }
            elseif ($ready.Count -gt 0) { 'awaiting_user' }
            elseif ($waiting.Count -gt 0 -and @($unavailableDiagnostics | Where-Object reason -NE 'window_closed').Count -eq 0) { 'window_closed' }
            elseif ($waiting.Count -gt 0) { 'observation_unavailable' } else { 'no_action' }
        activeSessionCount = @($Sessions | Where-Object { $_.closed -ne $true -and $_.detached -ne $true }).Count
        closedSessions = @($Sessions | Where-Object { $_.closed -eq $true } | Select-Object identity,closeReason,closedAt,completionConfirmed,targets)
    }
}
