[CmdletBinding()]
param(
    [string]$Root
)

$ErrorActionPreference = 'Stop'
trap {
    [ordered]@{
        schemaVersion = 1
        healthy = $false
        reason = 'health_check_error'
        checkedAt = (Get-Date).ToString('o')
        failedChecks = @('healthCheckExecution')
        checks = [ordered]@{ healthCheckExecution = $false }
    } | ConvertTo-Json -Depth 6
    exit 3
}

$root = if ($Root) { [System.IO.Path]::GetFullPath($Root) } else { Split-Path -Parent $PSScriptRoot }
. (Join-Path $PSScriptRoot 'TaskRuntimeBudget.ps1')
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
. (Join-Path $PSScriptRoot 'ManualAbandonment.ps1')
. (Join-Path $PSScriptRoot 'ResultContract.ps1')
. (Join-Path $PSScriptRoot 'PrivateRuntimePaths.ps1')

function Test-HealthPath([string]$Path) {
    return [bool]$Path -and (Test-Path -LiteralPath $Path)
}

function Test-HealthBookmarkSources([object]$Config) {
    $bookmarksPathIsArray = $Config.bookmarksPath -is [System.Array]
    $additionalSources = @($Config.additionalBookmarkSources | Where-Object { $null -ne $_ })
    if ($bookmarksPathIsArray -and $additionalSources.Count -gt 0) { return $false }

    $sources = if ($bookmarksPathIsArray) {
        @($Config.bookmarksPath)
    }
    else {
        @([pscustomobject]@{ path = [string]$Config.bookmarksPath; optional = $false }) + $additionalSources
    }
    if ($sources.Count -eq 0) { return $false }

    foreach ($source in $sources) {
        $sourcePath = if ($source -is [string]) { [string]$source } else { [string]$source.path }
        $optional = if ($source -is [string]) { $false } else { $source.optional -eq $true }
        if (-not $sourcePath) { return $false }
        if (-not $optional -and -not ((Test-HealthPath $sourcePath) -or (Test-HealthPath "$sourcePath.bak"))) {
            return $false
        }
    }
    return $true
}

function ConvertTo-HealthOrigin([object]$Value) {
    $raw = [string]$Value
    $uri = try { [uri]$raw } catch { $null }
    if (-not $raw -or $raw -ne $raw.Trim() `
        -or -not $uri -or $uri.Scheme -notin @('http', 'https') -or -not $uri.Host -or $uri.UserInfo `
        -or $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.Fragment) { return $null }
    return $uri.GetLeftPart([System.UriPartial]::Authority).TrimEnd('/').ToLowerInvariant()
}

function ConvertTo-HealthProvider([object]$Value) {
    $normalized = (([string]$Value).Trim().ToLowerInvariant() -replace '[\s._/-]+', '')
    switch ($normalized) {
        'github' { return 'GitHub' }
        'gitlab' { return 'GitLab' }
        'linuxdo' { return 'LinuxDO' }
        'google' { return 'Google' }
        'gitee' { return 'Gitee' }
        'discord' { return 'Discord' }
        'oauth' { return 'OAuth' }
        default { return $null }
    }
}

function ConvertTo-HealthAccountKey([string]$Value) {
    # Match JavaScript encodeURIComponent, which leaves these five characters unescaped.
    return [uri]::EscapeDataString($Value).Replace('%21', '!').Replace('%27', "'").Replace('%28', '(').Replace('%29', ')').Replace('%2A', '*')
}

function Get-HealthResultIdentity([object]$Target) {
    $origin = ConvertTo-HealthOrigin $Target.origin
    if (-not $origin) { return $null }
    $accountKey = [string]$Target.accountKey
    if ($accountKey) {
        $encodedAccountKey = ConvertTo-HealthAccountKey ($accountKey.Trim())
        return "$origin#account=$encodedAccountKey"
    }
    return $origin
}

function Get-HealthNestedAccountIdentity([string]$Origin, [object]$AccountResult) {
    $accountKey = if ($AccountResult.accountKey) { [string]$AccountResult.accountKey } else { [string]$AccountResult.accountId }
    if (-not $accountKey) { return $null }
    return Get-HealthResultIdentity ([pscustomobject]@{ origin = $Origin; accountKey = $accountKey })
}

function Get-HealthNestedAccountPlanIdentity([string]$Origin, [object]$AccountResult) {
    $identity = Get-HealthNestedAccountIdentity $Origin $AccountResult
    $provider = ConvertTo-HealthProvider $AccountResult.provider
    if (-not $identity -or -not $provider) { return $null }
    return "$identity`n$provider"
}

$configPath = Join-Path $root 'config\config.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    [ordered]@{
        schemaVersion = 1
        healthy = $false
        reason = 'not_initialized'
        checkedAt = (Get-Date).ToString('o')
        failedChecks = @('configPresent')
        checks = [ordered]@{ configPresent = $false }
    } | ConvertTo-Json -Depth 6
    exit 2
}

try {
    $configText = Get-Content -Raw -Encoding UTF8 -LiteralPath $configPath
    if (-not $configText -or -not $configText.TrimStart().StartsWith('{')) { throw 'Invalid configuration root' }
    $config = $configText | ConvertFrom-Json -ErrorAction Stop
    if ($config -isnot [pscustomobject]) { throw 'Invalid configuration root' }
} catch {
    [ordered]@{
        schemaVersion = 1
        healthy = $false
        reason = 'config_unreadable'
        checkedAt = (Get-Date).ToString('o')
        failedChecks = @('configReadable', 'runtimeConfigValid')
        checks = [ordered]@{ configPresent = $true; configReadable = $false; runtimeConfigValid = $false }
        configValidation = [ordered]@{
            ok = $false
            issues = @([ordered]@{ field = 'configuration'; code = 'config_unreadable'; severity = 'error' })
        }
        skippedChecks = @('configurationDependentChecks')
    } | ConvertTo-Json -Depth 6
    exit 2
}
$browserExecutable = if ($config.browserExecutable) { [string]$config.browserExecutable } else { [string]$config.chromeExecutable }
$latestPath = Join-Path $root 'logs\latest.json'
$manualAbandonPath = Join-Path $root 'tmp\manual-abandon.json'
$statePath = Join-Path $root 'data\site-state.json'
$notificationQuarantinePath = Join-Path $root 'data\notification-outbox\quarantine'
$notificationQuarantinedCount = @(Get-ChildItem -LiteralPath $notificationQuarantinePath -Filter '*.invalid.json' -File -ErrorAction SilentlyContinue).Count
$taskName = if ($config.schedulerTaskName) { [string]$config.schedulerTaskName } else { 'CodexBookmarkDailyCheckin' }
$runKeyName = if ($config.schedulerRunKeyName) { [string]$config.schedulerRunKeyName } else { 'CodexBookmarkDailyCheckin' }
$scheduledTaskQueryAvailable = $true
$scheduledTask = try {
    Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
} catch {
    if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') { $scheduledTaskQueryAvailable = $false }
    $null
}
$scheduledTaskEnabled = $scheduledTask -and [string]$scheduledTask.State -ne 'Disabled'
$runKeyQueryAvailable = $true
$runValue = try {
    $runProperties = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction Stop
    [string]$runProperties.$runKeyName
} catch {
    if ($_.FullyQualifiedErrorId -notlike 'PathNotFound*' -and $_.FullyQualifiedErrorId -notlike 'ItemNotFound*') {
        $runKeyQueryAvailable = $false
    }
    $null
}
$schedulerScript = Join-Path $PSScriptRoot 'Start-UserScheduler.ps1'
$watchdogScript = Join-Path $PSScriptRoot 'Ensure-UserScheduler.ps1'
$processQueryAvailable = $true
$processInventory = try { @(Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='powershell.exe'" -ErrorAction Stop) }
    catch { $processQueryAvailable = $false; @() }
$schedulerCount = if ($processQueryAvailable) { @($processInventory | Where-Object {
    $_.Name -in @('pwsh.exe', 'powershell.exe') -and $_.CommandLine -like "*-File*$schedulerScript*"
}).Count } else { $null }
$watchdogCount = if ($processQueryAvailable) { @($processInventory | Where-Object {
    $_.Name -in @('pwsh.exe', 'powershell.exe') -and $_.CommandLine -like "*-File*$watchdogScript*"
}).Count } else { $null }
$latest = if (Test-Path -LiteralPath $latestPath) { Get-Content -Raw -Encoding UTF8 -LiteralPath $latestPath | ConvertFrom-Json } else { $null }
$schedulerStatePath = Join-Path $root 'data\scheduler-state.json'
$schedulerState = if (Test-Path -LiteralPath $schedulerStatePath) { try { Get-Content -Raw -Encoding UTF8 -LiteralPath $schedulerStatePath | ConvertFrom-Json } catch { $null } } else { $null }
$heartbeatPath = Join-Path $root 'data\scheduler-heartbeat.json'
$heartbeat = if (Test-Path -LiteralPath $heartbeatPath) { try { Get-Content -Raw -Encoding UTF8 -LiteralPath $heartbeatPath | ConvertFrom-Json } catch { $null } } else { $null }
$heartbeatMaxAgeMinutes = if ($heartbeat -and [string]$heartbeat.phase -eq 'running_checkin') { Get-CheckinTaskRuntimeBudgetMinutes $config } else { 5 }
$heartbeatUpdatedAt = [datetime]::MinValue
$heartbeatTimestampValid = $false
if ($heartbeat) {
    if ($heartbeat.updatedAt -is [datetime]) {
        $heartbeatUpdatedAt = ([datetime]$heartbeat.updatedAt).ToUniversalTime()
        $heartbeatTimestampValid = $true
    }
    elseif ($heartbeat.updatedAt -is [datetimeoffset]) {
        $heartbeatUpdatedAt = ([datetimeoffset]$heartbeat.updatedAt).UtcDateTime
        $heartbeatTimestampValid = $true
    }
    else {
        $heartbeatTimestampValid = [datetime]::TryParse([string]$heartbeat.updatedAt, [ref]$heartbeatUpdatedAt)
        if ($heartbeatTimestampValid) { $heartbeatUpdatedAt = $heartbeatUpdatedAt.ToUniversalTime() }
    }
}
$heartbeatAge = if ($heartbeatTimestampValid) {
    (Get-Date).ToUniversalTime() - $heartbeatUpdatedAt
}
else {
    [timespan]::MaxValue
}
$heartbeatFresh = $heartbeatTimestampValid -and $heartbeatAge -lt [timespan]::FromMinutes($heartbeatMaxAgeMinutes)

$currentPlan = $null
$currentPlanReadable = $false
$runtimeIntegrity = $null
$runtimeIntegrityReadable = $false
$integrityExitCode = 1
$configValidation = [pscustomobject]@{ ok = $false; issues = @('config_validation_unavailable') }
$ocrModel = [pscustomobject]@{ ok = $false; code = 'ocr_model_unreadable' }
try {
    $node = Resolve-CheckinNode $config
    $probeOutput = @(& $node (Join-Path $PSScriptRoot '..\src\health-probes.mjs') '--root' $root 2>$null)
    if ($LASTEXITCODE -eq 0 -and $probeOutput.Count -gt 0) {
        $probes = ($probeOutput -join [Environment]::NewLine) | ConvertFrom-Json
        if ($probes.schemaVersion -ne 1) { throw 'invalid_health_probes' }
        $currentPlan = $probes.currentPlan
        $currentPlanReadable = $null -ne $currentPlan.targetCount `
            -and $null -ne $currentPlan.identities `
            -and $null -ne $currentPlan.accountGroups
        $runtimeIntegrity = $probes.runtimeIntegrity
        $runtimeIntegrityReadable = $runtimeIntegrity.schemaVersion -eq 1 -and $null -ne $runtimeIntegrity.ok
        $integrityExitCode = if ($runtimeIntegrity.ok -eq $true) { 0 } else { 1 }
        if ($null -ne $probes.configValidation.ok) { $configValidation = $probes.configValidation }
        if ($null -ne $probes.ocrModel.ok) { $ocrModel = $probes.ocrModel }
    }
} catch {
    $currentPlan = $null
    $currentPlanReadable = $false
}

$minimumTargets = [Math]::Max(1, [int]$config.minimumBookmarkTargetCount)
$latestPlannedTotal = if ($latest -and $null -ne $latest.plannedTotal) { [int]$latest.plannedTotal } else { 0 }
$latestProcessedTotal = if ($latest -and $null -ne $latest.processedTotal) { [int]$latest.processedTotal } elseif ($latest) { @($latest.results).Count } else { 0 }
$latestRunToday = $latest -and [string]$latest.runId -like "$(Get-Date -Format 'yyyyMMdd')-*"
$abandonedOrigins = Get-TodayAbandonedOrigins -Path $manualAbandonPath -Now (Get-Date)
$latestAbandonedCount = if ($latestRunToday) { @($latest.results | Where-Object {
    $origin = ConvertTo-ManualAbandonmentOrigin $_.origin
    $origin -and $abandonedOrigins.ContainsKey($origin) -and -not (Test-ConfirmedNotAvailable $_)
}).Count } else { 0 }
$problemCount = if ($latest) { @($latest.results | Where-Object {
    $origin = ConvertTo-ManualAbandonmentOrigin $_.origin
    $isAbandoned = $latestRunToday -and $origin -and $abandonedOrigins.ContainsKey($origin)
    -not (Test-CheckinResultTerminal $_) -and -not $isAbandoned
}).Count } else { $null }
$latestResultComplete = $latest `
    -and $latestRunToday `
    -and [string]$latest.runState -eq 'final' `
    -and $latest.isComplete -eq $true `
    -and $latestPlannedTotal -ge $minimumTargets `
    -and $latestProcessedTotal -eq $latestPlannedTotal `
    -and @($latest.results).Count -eq $latestPlannedTotal

$currentPlanIdentities = if ($currentPlanReadable) { @($currentPlan.identities | ForEach-Object { [string]$_ } | Sort-Object -Unique) } else { @() }
$currentPlanFingerprint = if ($currentPlanReadable) { [string]$currentPlan.planFingerprint } else { '' }
$latestPlanFingerprint = ''
if ($latest) {
    $latestPlanFingerprint = [string]$latest.planFingerprint
    if (-not $latestPlanFingerprint -and $latest.bookmarkSummary) {
        $latestPlanFingerprint = [string]$latest.bookmarkSummary.planFingerprint
    }
}
$latestPlanFingerprintPresent = -not [string]::IsNullOrWhiteSpace($latestPlanFingerprint)
$latestPlanFingerprintMatches = -not $latestPlanFingerprintPresent `
    -or ($currentPlanReadable -and $currentPlanFingerprint -eq $latestPlanFingerprint)
$latestPlanIdentities = if ($latest) { @(
    @($latest.results) | ForEach-Object { Get-HealthResultIdentity $_ } | Where-Object { $_ } | Sort-Object -Unique
) } else { @() }
$currentPlannedTotal = if ($currentPlanReadable) { [int]$currentPlan.targetCount } else { $null }
$currentPlanIdentityReady = $currentPlanReadable -and $currentPlanIdentities.Count -eq $currentPlannedTotal
$latestPlanIdentityReady = $latest `
    -and @($latest.results).Count -eq $latestPlannedTotal `
    -and $latestPlanIdentities.Count -eq $latestPlannedTotal
$latestTopLevelMatchesCurrentPlan = $currentPlanIdentityReady `
    -and $latestPlanIdentityReady `
    -and $currentPlannedTotal -eq $latestPlannedTotal `
    -and @(Compare-Object -ReferenceObject $currentPlanIdentities -DifferenceObject $latestPlanIdentities).Count -eq 0 `
    -and $latestPlanFingerprintMatches

$currentAccountGroups = @(if ($currentPlanReadable) { @($currentPlan.accountGroups) } else { @() })
$currentAccountIdentityCount = @($currentAccountGroups | ForEach-Object { @($_.identities) }).Count
$expectedAccountGroupOrigins = @($currentAccountGroups | ForEach-Object {
    ConvertTo-HealthOrigin $_.origin
} | Where-Object { $_ } | Sort-Object -Unique)
$latestNestedAccountParents = @()
$latestNestedAccountInvalidOriginCount = 0
if ($latest) {
    foreach ($result in @($latest.results)) {
        $accountResultsProperty = $result.PSObject.Properties['accountResults']
        if ($null -eq $accountResultsProperty) { continue }
        $parentOrigin = ConvertTo-HealthOrigin $result.origin
        if (-not $parentOrigin) {
            $latestNestedAccountInvalidOriginCount++
            continue
        }
        $latestNestedAccountParents += [pscustomobject]@{
            Origin = $parentOrigin
            Result = $result
            AccountResults = @($accountResultsProperty.Value)
            Abandoned = [bool]($latestRunToday -and $abandonedOrigins.ContainsKey($parentOrigin))
        }
    }
}
$latestNestedAccountOrigins = @($latestNestedAccountParents | ForEach-Object {
    [string]$_.Origin
} | Sort-Object -Unique)
$nestedAccountParentOriginDifferenceCount = if ($expectedAccountGroupOrigins.Count -gt 0 -and $latestNestedAccountOrigins.Count -gt 0) {
    @(Compare-Object -ReferenceObject $expectedAccountGroupOrigins -DifferenceObject $latestNestedAccountOrigins).Count
}
else {
    $expectedAccountGroupOrigins.Count + $latestNestedAccountOrigins.Count
}
$nestedAccountParentOriginsMatch = $currentPlanReadable `
    -and $expectedAccountGroupOrigins.Count -eq @($currentAccountGroups).Count `
    -and $latestNestedAccountInvalidOriginCount -eq 0 `
    -and $latestNestedAccountOrigins.Count -eq $expectedAccountGroupOrigins.Count `
    -and $nestedAccountParentOriginDifferenceCount -eq 0
$latestAccountIdentityCount = 0
$latestAccountProblemCount = @($latestNestedAccountParents | ForEach-Object {
    if (-not $_.Abandoned) {
        @($_.AccountResults) | Where-Object { $_.status -notin @('signed', 'already_signed') }
    }
}).Count
$latestAccountAggregateMismatchCount = 0
$latestAccountPlanMismatchCount = 0
$latestAccountsMatchCurrentPlan = [bool]$nestedAccountParentOriginsMatch
foreach ($parent in $latestNestedAccountParents) {
    $latestAccountIdentityCount += @($parent.AccountResults | ForEach-Object {
        Get-HealthNestedAccountIdentity $parent.Origin $_
    } | Where-Object { $_ } | Sort-Object -Unique).Count
}
foreach ($group in $currentAccountGroups) {
    $groupOrigin = ConvertTo-HealthOrigin $group.origin
    $expectedIdentities = @($group.identities | ForEach-Object { [string]$_ } | Sort-Object -Unique)
    $expectedAccounts = @($group.accounts)
    $expectedAccountPlans = @($expectedAccounts | ForEach-Object {
        $identity = [string]$_.identity
        $provider = ConvertTo-HealthProvider $_.provider
        if ($identity -and $provider) { "$identity`n$provider" }
    } | Sort-Object -Unique)
    $expectedAccountPlanIdentities = @($expectedAccounts | ForEach-Object { [string]$_.identity } | Where-Object { $_ } | Sort-Object -Unique)
    $parentEntries = @($latestNestedAccountParents | Where-Object { $_.Origin -eq $groupOrigin })
    if (-not $groupOrigin `
        -or $expectedIdentities.Count -eq 0 `
        -or $expectedAccounts.Count -ne $expectedIdentities.Count `
        -or $expectedAccountPlans.Count -ne $expectedIdentities.Count `
        -or $expectedAccountPlanIdentities.Count -ne $expectedIdentities.Count `
        -or @(Compare-Object -ReferenceObject $expectedIdentities -DifferenceObject $expectedAccountPlanIdentities).Count -ne 0 `
        -or $parentEntries.Count -ne 1) {
        $latestAccountsMatchCurrentPlan = $false
        $latestAccountPlanMismatchCount += 1
        continue
    }
    $parentResult = $parentEntries[0].Result
    $accountResults = @($parentEntries[0].AccountResults)
    $actualIdentities = @($accountResults | ForEach-Object {
        Get-HealthNestedAccountIdentity $groupOrigin $_
    } | Where-Object { $_ } | Sort-Object -Unique)
    $actualAccountPlans = @($accountResults | ForEach-Object {
        Get-HealthNestedAccountPlanIdentity $groupOrigin $_
    } | Where-Object { $_ } | Sort-Object -Unique)
    $completedStatuses = @($accountResults | ForEach-Object { [string]$_.status } | Where-Object { $_ -in @('signed', 'already_signed') })
    if ($accountResults.Count -gt 0 -and $completedStatuses.Count -eq $accountResults.Count) {
        $expectedAggregateStatus = if ($completedStatuses -contains 'signed') { 'signed' } else { 'already_signed' }
        if ([string]$parentResult.status -ne $expectedAggregateStatus) {
            $latestAccountAggregateMismatchCount += 1
            $latestAccountsMatchCurrentPlan = $false
        }
    }
    if ($actualIdentities.Count -ne $expectedIdentities.Count `
        -or $accountResults.Count -ne $expectedIdentities.Count `
        -or @(Compare-Object -ReferenceObject $expectedIdentities -DifferenceObject $actualIdentities).Count -ne 0) {
        $latestAccountsMatchCurrentPlan = $false
    }
    if ($actualAccountPlans.Count -ne $expectedAccountPlans.Count `
        -or @(Compare-Object -ReferenceObject $expectedAccountPlans -DifferenceObject $actualAccountPlans).Count -ne 0) {
        $latestAccountPlanMismatchCount += 1
        $latestAccountsMatchCurrentPlan = $false
    }
}
$latestMatchesCurrentPlan = $latestTopLevelMatchesCurrentPlan -and $latestAccountsMatchCurrentPlan
$latestExecutionComplete = [bool]$latestResultComplete
$latestBusinessComplete = [bool]$latestExecutionComplete `
    -and [bool]$latestMatchesCurrentPlan `
    -and $null -ne $problemCount `
    -and $problemCount -eq 0 `
    -and $latestAccountProblemCount -eq 0
$reportStatus = if (-not $latest) { 'missing' }
    elseif (-not $latestExecutionComplete) { 'incomplete' }
    elseif ($latestBusinessComplete) { 'complete' }
    else { 'needs_attention' }
$pendingExternalCount = if ($latest) { @($latest.results | Where-Object {
    [string]$_.status -eq 'deferred' `
        -or [string]$_.status -in @('login_required', 'interactive_challenge', 'managed_challenge', 'managed_challenge_timeout')
}).Count } else { 0 }
$runDueNow = $false
try {
    $scheduledToday = [datetime]::ParseExact("$((Get-Date).ToString('yyyy-MM-dd')) $([string]$config.schedule)", 'yyyy-MM-dd HH:mm', $null)
    $runDueNow = (Get-Date) -ge $scheduledToday -and -not $latestBusinessComplete
}
catch { $runDueNow = $false }

$scheduleValid = [string]$config.schedule -match '^([01]\d|2[0-3]):[0-5]\d$'
$probeInterval = if ($null -ne $config.schedulerProbeIntervalMinutes) { [int]$config.schedulerProbeIntervalMinutes } else { 60 }
$probeInterval = [Math]::Max(30, [Math]::Min(180, $probeInterval))
$expectedTriggerMinutes = @()
if ($scheduleValid) {
    $scheduleParts = [string]$config.schedule -split ':'
    $scheduleStartMinutes = ([int]$scheduleParts[0] * 60) + [int]$scheduleParts[1]
    $expectedTriggerMinutes = @(
        for ($minute = $scheduleStartMinutes; $minute -lt 24 * 60; $minute += $probeInterval) { $minute }
    )
}
$actualTriggerMinutes = @(
    if ($scheduledTask) {
        @($scheduledTask.Triggers | Where-Object {
            [string]$_.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger'
        } | ForEach-Object {
            try {
                $start = [datetimeoffset]$_.StartBoundary
                ($start.Hour * 60) + $start.Minute
            } catch { }
        } | Sort-Object -Unique)
    }
)
# A paused task can still have a valid trigger configuration.
$scheduledTaskTriggerFrequencyValid = [bool]$scheduledTask `
    -and $expectedTriggerMinutes.Count -gt 0 `
    -and $expectedTriggerMinutes.Count -eq $actualTriggerMinutes.Count `
    -and @(Compare-Object -ReferenceObject $expectedTriggerMinutes -DifferenceObject $actualTriggerMinutes).Count -eq 0
$scheduledTaskActionValid = if ($scheduledTask) {
    $actions = @($scheduledTask.Actions)
    if ($actions.Count -ne 1) { $false }
    else {
        $arguments = [string]$actions[0].Arguments
        $arguments.IndexOf($schedulerScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 `
            -and $arguments -match '(?:^|\s)-Once(?:\s|$)'
    }
} else { $false }
$scheduledTaskReady = $scheduledTaskEnabled -and $scheduledTaskActionValid -and $scheduledTaskTriggerFrequencyValid
$userSchedulerReady = [bool]$runValue -and $schedulerCount -eq 1 -and $watchdogCount -eq 1 -and [bool]$heartbeatFresh
$useUserScheduler = [bool]$runValue -and -not $scheduledTaskReady
$effectiveSchedulerReady = if ($useUserScheduler) { $userSchedulerReady } else { $scheduledTaskReady }
$schedulerExpectedState = if ($config.schedulerExpectedState -ceq 'paused') { 'paused' } else { 'active' }
$schedulerPauseConfirmed = $schedulerExpectedState -eq 'paused' -and $scheduledTaskQueryAvailable `
    -and $processQueryAvailable -and $runKeyQueryAvailable -and -not $scheduledTaskEnabled -and -not $runValue `
    -and $schedulerCount -eq 0 -and $watchdogCount -eq 0
$notificationMode = [string]$config.notification.mode
$notificationReady = $notificationMode -in @('', 'none') -or (
    $notificationMode -eq 'command' -and
    ((Test-HealthPath ([string]$config.notification.executable)) -or (Get-Command ([string]$config.notification.executable) -ErrorAction SilentlyContinue))
)
$automationUserDataDir = [string]$config.automationUserDataDir
$dataRoot = [System.IO.Path]::GetFullPath((Join-Path $root 'data'))
$dataPrefix = $dataRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$nativeWafProfiles = @(
    @($config.nativeWafPreflightUrls) + @($config.nativeChallengePreflight) | Where-Object {
        $_ -isnot [string] -and -not [string]::IsNullOrWhiteSpace([string]$_.automationUserDataDir)
    } | ForEach-Object {
        $candidate = try {
            if ([System.IO.Path]::IsPathRooted([string]$_.automationUserDataDir)) {
                [System.IO.Path]::GetFullPath([string]$_.automationUserDataDir)
            } else {
                [System.IO.Path]::GetFullPath((Join-Path $root ([string]$_.automationUserDataDir)))
            }
        } catch { $null }
        $entryOrigin = try { ([uri][string]$_.url).GetLeftPart([System.UriPartial]::Authority) } catch { $null }
        [pscustomobject]@{
            origin = $entryOrigin
            path = $candidate
            valid = $candidate -and $candidate.StartsWith($dataPrefix, [System.StringComparison]::OrdinalIgnoreCase)
            present = $candidate -and (Test-HealthPath (Join-Path $candidate 'Local State'))
        }
    }
)
$reservedProfilePaths = @(
    $automationUserDataDir
    @($config.agentrouterAccounts | ForEach-Object { [string]$_.automationUserDataDir })
) | Where-Object { $_ } | ForEach-Object {
    try {
        if ([System.IO.Path]::IsPathRooted($_)) { [System.IO.Path]::GetFullPath($_) }
        else { [System.IO.Path]::GetFullPath((Join-Path $root $_)) }
    } catch { }
}
$allProfileEntries = @(
    @($reservedProfilePaths | ForEach-Object { [pscustomobject]@{ path = $_; origin = 'reserved' } })
    @($nativeWafProfiles | Where-Object { $_.valid } | ForEach-Object { [pscustomobject]@{ path = $_.path; origin = $_.origin } })
)
$duplicateProfileGroups = @($allProfileEntries | Group-Object { $_.path.ToLowerInvariant() } | Where-Object {
    @($_.Group.origin | Sort-Object -Unique).Count -gt 1
})
$privatePermissions = Test-CheckinPrivatePermissions $root $config
$checks = [ordered]@{
    privateRuntimePermissions = [bool]$privatePermissions.ok
    runtimeConfigValid = [bool]$configValidation.ok
    configPresent = $true
    runtimeIntegrityReadable = [bool]$runtimeIntegrityReadable
    runtimeIntegrityValid = [bool]$runtimeIntegrityReadable -and $integrityExitCode -eq 0 -and $runtimeIntegrity.ok -eq $true
    bookmarksReadable = Test-HealthBookmarkSources $config
    currentPlanReadable = [bool]$currentPlanReadable
    browserExecutablePresent = Test-HealthPath $browserExecutable
    automationProfilePresent = [bool]$automationUserDataDir -and (Test-HealthPath (Join-Path $automationUserDataDir 'Local State'))
    nativeWafProfilesValid = @($nativeWafProfiles | Where-Object { -not $_.valid }).Count -eq 0
    nativeWafProfilesPresent = @($nativeWafProfiles | Where-Object { -not $_.present }).Count -eq 0
    automationProfilesUnique = $duplicateProfileGroups.Count -eq 0
    notificationReady = [bool]$notificationReady
    notificationOutboxClean = $notificationQuarantinedCount -eq 0
    schedulerTaskQueryAvailable = if ($scheduledTaskQueryAvailable) { $true } else { $null }
    schedulerProcessQueryAvailable = if ($processQueryAvailable) { $true } else { $null }
    schedulerRunKeyQueryAvailable = if ($runKeyQueryAvailable) { $true } else { $null }
    schedulerReady = if (-not $scheduledTaskQueryAvailable -or -not $processQueryAvailable -or -not $runKeyQueryAvailable) { $null }
        elseif ($schedulerExpectedState -eq 'paused') { [bool]$schedulerPauseConfirmed } else { [bool]$effectiveSchedulerReady }
    schedulerUnique = if (-not $processQueryAvailable -or -not $scheduledTaskQueryAvailable -or -not $runKeyQueryAvailable) { $null }
        elseif ($schedulerExpectedState -eq 'paused') { [bool]$schedulerPauseConfirmed }
        elseif ($useUserScheduler) { $schedulerCount -eq 1 -and $watchdogCount -eq 1 } elseif ($scheduledTaskReady) { $true } else { $false }
    schedulerTaskActionValid = if (-not $scheduledTaskQueryAvailable) { $null }
        elseif ($useUserScheduler) { $true }
        elseif ($scheduledTask) { [bool]$scheduledTaskActionValid }
        elseif (-not $runKeyQueryAvailable -or -not $processQueryAvailable) { $null }
        elseif ($useUserScheduler -or $schedulerPauseConfirmed) { $true } else { $false }
    schedulerTaskTriggerFrequencyValid = if (-not $scheduledTaskQueryAvailable) { $null }
        elseif ($useUserScheduler) { $true }
        elseif ($scheduledTask) { [bool]$scheduledTaskTriggerFrequencyValid }
        elseif (-not $runKeyQueryAvailable -or -not $processQueryAvailable) { $null }
        elseif ($useUserScheduler -or $schedulerPauseConfirmed) { $true } else { $false }
    schedulerHeartbeatFresh = if (-not $processQueryAvailable -or -not $scheduledTaskQueryAvailable -or -not $runKeyQueryAvailable) { $null }
        elseif ($schedulerExpectedState -eq 'paused') { [bool]$schedulerPauseConfirmed }
        elseif ($useUserScheduler) { [bool]$heartbeatFresh } elseif ($scheduledTaskReady) { $true } else { $false }
    latestResultPresent = [bool]$latest
    latestRunToday = [bool]$latestRunToday
    latestResultComplete = [bool]$latestResultComplete
    latestExecutionComplete = [bool]$latestExecutionComplete
    latestBusinessComplete = [bool]$latestBusinessComplete
    latestMatchesCurrentPlan = [bool]$latestMatchesCurrentPlan
    latestPlanFingerprintMatches = [bool]$latestPlanFingerprintMatches
    latestAccountResultsConfirmed = [bool]$latestAccountsMatchCurrentPlan -and $latestAccountProblemCount -eq 0
    latestResultConfirmed = [bool]$latestResultComplete -and [bool]$latestMatchesCurrentPlan -and $null -ne $problemCount -and $problemCount -eq 0 -and $latestAccountProblemCount -eq 0
    siteStatePresent = Test-Path -LiteralPath $statePath
}
$failedChecks = @($checks.GetEnumerator() | Where-Object { $null -ne $_.Value -and -not [bool]$_.Value } | ForEach-Object { [string]$_.Key })
$unavailableChecks = @($checks.GetEnumerator() | Where-Object { $null -eq $_.Value } | ForEach-Object { [string]$_.Key })
$healthy = $failedChecks.Count -eq 0 -and $unavailableChecks.Count -eq 0
[ordered]@{
    schemaVersion = 1
    healthy = $healthy
    reason = if ($failedChecks.Count -gt 0) { 'checks_failed' } elseif ($unavailableChecks.Count -gt 0) { 'checks_unavailable' } else { 'ok' }
    checkedAt = (Get-Date).ToString('o')
    failedChecks = $failedChecks
    unavailableChecks = $unavailableChecks
    warnings = @(
        if ($configValidation.configSourceState.configSourceDrift -eq $true) { 'config_source_drift' }
        elseif ($configValidation.configSourceState.status -eq 'unreadable') { 'config_source_state_unreadable' }
        if (-not $scheduledTaskQueryAvailable) { 'scheduled_task_query_unavailable' }
        if (-not $processQueryAvailable) { 'process_query_unavailable' }
        if (-not $runKeyQueryAvailable) { 'scheduler_run_key_query_unavailable' }
    )
    privateRuntimePermissions = $privatePermissions
    configValidation = $configValidation
    configSourceState = $configValidation.configSourceState
    ocrModel = $ocrModel
    schedule = [string]$config.schedule
    browser = [string]$config.browser
    browserProcessName = [string]$config.browserProcessName
    schedulerMode = if ($useUserScheduler) { 'user_scheduler' } elseif ($scheduledTask) { if ($scheduledTaskEnabled) { 'windows_task' } else { 'windows_task_disabled' } } else { 'none' }
    schedulerExpectedProbeIntervalMinutes = $probeInterval
    schedulerActualDailyTriggerMinutes = @($actualTriggerMinutes)
    schedulerTaskActionValid = [bool]$scheduledTaskActionValid
    schedulerTaskTriggerFrequencyValid = [bool]$scheduledTaskTriggerFrequencyValid
    nativeWafProfileCount = $nativeWafProfiles.Count
    scheduledTaskEnabled = [bool]$scheduledTaskEnabled
    schedulerExpectedState = $schedulerExpectedState
    schedulerPauseConfirmed = [bool]$schedulerPauseConfirmed
    schedulerStatus = if (-not $scheduledTaskQueryAvailable -or -not $processQueryAvailable -or -not $runKeyQueryAvailable) { 'unknown' }
        elseif ($scheduledTaskEnabled -or $schedulerCount -gt 0 -or $watchdogCount -gt 0) { 'active' }
        elseif ($scheduledTask -or $runValue -or $schedulerExpectedState -eq 'paused') { 'paused' } else { 'not_installed' }
    schedulerProcessCount = $schedulerCount
    watchdogProcessCount = $watchdogCount
    latestRunId = if ($latest) { [string]$latest.runId } else { $null }
    latestSiteCount = if ($latest) { @($latest.results).Count } else { $null }
    currentPlannedTotal = $currentPlannedTotal
    latestPlannedTotal = if ($latest -and $null -ne $latest.plannedTotal) { [int]$latest.plannedTotal } else { $null }
    currentPlanMatchesLatest = [bool]$latestMatchesCurrentPlan
    currentPlanFingerprint = if ($currentPlanFingerprint) { $currentPlanFingerprint } else { $null }
    latestPlanFingerprint = if ($latestPlanFingerprintPresent) { $latestPlanFingerprint } else { $null }
    latestPlanFingerprintMatches = [bool]$latestPlanFingerprintMatches
    reportStatus = $reportStatus
    latestExecutionComplete = [bool]$latestExecutionComplete
    latestBusinessComplete = [bool]$latestBusinessComplete
    runDueNow = [bool]$runDueNow
    pendingExternalCount = [int]$pendingExternalCount
    currentPlanIdentityCount = $currentPlanIdentities.Count
    latestPlanIdentityCount = $latestPlanIdentities.Count
    currentAccountIdentityCount = $currentAccountIdentityCount
    latestAccountIdentityCount = $latestAccountIdentityCount
    latestProblemCount = $problemCount
    latestAbandonedCount = $latestAbandonedCount
    latestAccountProblemCount = $latestAccountProblemCount
    latestAccountAggregateMismatchCount = $latestAccountAggregateMismatchCount
    latestAccountPlanMismatchCount = $latestAccountPlanMismatchCount
    schedulerAttemptsToday = if ($schedulerState) { [int]$schedulerState.attemptsToday } else { 0 }
    schedulerNextEligibleAt = if ($schedulerState -and $schedulerState.nextEligibleAt) { try { ([datetime]$schedulerState.nextEligibleAt).ToString('o') } catch { [string]$schedulerState.nextEligibleAt } } else { $null }
    schedulerReportComplete = if ($schedulerState) { [bool]$schedulerState.reportComplete } else { $false }
    notificationQuarantinedCount = $notificationQuarantinedCount
    runtimeIntegrity = $runtimeIntegrity
    latestRunCodeStatus = if ($latest.runtimeCode.status -ne 'recorded' -or -not $latest.runtimeCode.codeFingerprint) { 'not_recorded' } elseif (-not $runtimeIntegrityReadable) { 'unknown' } elseif ($latest.runtimeCode.codeFingerprint -eq $runtimeIntegrity.codeFingerprint) { 'matching' } else { 'different' }
    checks = $checks
} | ConvertTo-Json -Depth 6
if ($failedChecks.Count -gt 0) { exit 2 }
if ($unavailableChecks.Count -gt 0) { exit 3 }
exit 0
