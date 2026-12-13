function Remove-RunLockOwnedByProcess {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$LockPath,
        [Parameter(Mandatory)][int]$ProcessId,
        [Parameter(Mandatory)][datetime]$ProcessStartedAt
    )

    $guardPath = "$LockPath.guard"
    $ownsGuard = $false
    for ($attempt = 0; $attempt -lt 100; $attempt++) {
        try {
            $null = New-Item -ItemType Directory -Path $guardPath -ErrorAction Stop
            $ownsGuard = $true
            break
        } catch {
            $guard = Get-Item -LiteralPath $guardPath -Force -ErrorAction SilentlyContinue
            if (-not $guard) { continue }
            if (-not $guard.PSIsContainer -or ($guard.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
            if (((Get-Date).ToUniversalTime() - $guard.LastWriteTimeUtc).TotalMilliseconds -gt 10000) {
                # A guard contains no data. Never recursively delete an unexpected tree.
                try { [IO.Directory]::Delete($guardPath) } catch { }
                continue
            }
            Start-Sleep -Milliseconds 50
        }
    }
    if (-not $ownsGuard) { return $false }
    try {
        if (-not (Test-Path -LiteralPath $LockPath -PathType Leaf)) { return $false }
        $owner = Get-Content -Raw -Encoding UTF8 -LiteralPath $LockPath | ConvertFrom-Json
        if ($owner.cleanupRequired -eq $true) { return $false }
        if ([int]$owner.pid -ne $ProcessId -or [string]::IsNullOrWhiteSpace([string]$owner.nonce)) { return $false }
        if (-not [string]::IsNullOrWhiteSpace([string]$owner.processStartedAt)) {
            $recordedStart = ([datetime]$owner.processStartedAt).ToUniversalTime()
            $expectedStart = $ProcessStartedAt.ToUniversalTime()
            if ([Math]::Abs(($recordedStart - $expectedStart).TotalSeconds) -gt 5) { return $false }
        }
        Remove-Item -LiteralPath $LockPath -Force
        return $true
    }
    catch {
        return $false
    }
    finally {
        try { [IO.Directory]::Delete($guardPath) } catch { }
    }
}
